import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const apiBaseUrl = process.env.TWIGGY_API_URL ?? "http://localhost:4000";
const mcpUrl = new URL("/mcp", apiBaseUrl);
const expectedTools = [
  "search_restaurants",
  "get_menu",
  "add_to_cart",
  "view_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
];

const tokenResponseSchema = z.object({ token: z.string().min(1) });
const toolResponseSchema = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});
const searchDataSchema = z.object({
  restaurants: z.array(z.object({ id: z.string(), city: z.string() }).passthrough()),
});
const menuDataSchema = z.object({
  menu_items: z.array(
    z.object({
      id: z.string(),
      is_available: z.boolean(),
      is_safe_for_user: z.boolean(),
      safety_blocks: z.array(z.string()),
    }).passthrough(),
  ),
});
const successEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.unknown(),
});
const errorEnvelopeSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
});

function getSuccessfulData<T>(result: unknown, schema: z.ZodType<T>): T {
  const parsedResult = toolResponseSchema.parse(result);
  assert.notEqual(parsedResult.isError, true, "Expected the MCP tool call to succeed.");
  const envelope = successEnvelopeSchema.parse(parsedResult.structuredContent);
  return schema.parse(envelope.data);
}

function getToolErrorCode(result: unknown): string {
  const parsedResult = toolResponseSchema.parse(result);
  assert.equal(parsedResult.isError, true, "Expected the MCP tool call to be rejected.");
  return errorEnvelopeSchema.parse(parsedResult.structuredContent).code;
}

async function main(): Promise<void> {
  const unauthorized = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(unauthorized.status, 401, "Unauthenticated MCP requests must be rejected.");

  const tokenResponse = await fetch(new URL("/api/eval/token", apiBaseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanuts"],
      city: "Bengaluru",
      budget: 1000,
    }),
  });
  assert.equal(tokenResponse.status, 200, "Could not create an MCP smoke-test eval token.");
  const token = tokenResponseSchema.parse(await tokenResponse.json()).token;

  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "twiggy-genie-smoke", version: "1.0.0" });

  try {
    await client.connect(transport);
    const toolList = await client.listTools();
    assert.deepEqual(
      toolList.tools.map((tool) => tool.name).sort(),
      [...expectedTools].sort(),
      "The MCP server must publish exactly the eight required tools.",
    );

    const searchResult = await client.callTool({
      name: "search_restaurants",
      arguments: { city: "Bengaluru", diet: "veg", open_only: true, limit: 50 },
    });
    const searchData = getSuccessfulData(searchResult, searchDataSchema);
    assert.ok(searchData.restaurants.length > 0, "Expected seeded restaurants in Bengaluru.");
    assert.ok(
      searchData.restaurants.every((restaurant) => restaurant.city.toLowerCase() === "bengaluru"),
      "Restaurant search returned a result outside the requested city.",
    );

    const fakeOrderResult = await client.callTool({
      name: "place_order",
      arguments: {
        confirmation_id: "00000000-0000-4000-8000-000000000000",
        high_value_confirmed: true,
      },
    });
    assert.equal(getToolErrorCode(fakeOrderResult), "INVALID_CONFIRMATION");

    let unsafeItemId: string | undefined;
    for (const restaurant of searchData.restaurants) {
      const menuResult = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: restaurant.id, include_unsafe: true },
      });
      const menuData = getSuccessfulData(menuResult, menuDataSchema);
      const unsafeItem = menuData.menu_items.find(
        (item) =>
          item.is_available &&
          !item.is_safe_for_user &&
          item.safety_blocks.some((block) =>
            block.startsWith("DIET_BLOCK:") || block.startsWith("ALLERGEN_BLOCK:"),
          ),
      );
      if (unsafeItem) {
        unsafeItemId = unsafeItem.id;
        break;
      }
    }
    assert.ok(unsafeItemId, "No available diet/allergen-blocked dish was found for the smoke test.");

    const addResult = await client.callTool({
      name: "add_to_cart",
      arguments: { menu_item_id: unsafeItemId, quantity: 1 },
    });
    assert.ok(
      ["DIET_BLOCK", "ALLERGEN_BLOCK"].includes(getToolErrorCode(addResult)),
      "The server did not reject the unsafe dish with its guardrail code.",
    );
  } finally {
    await client.close();
  }

  console.log("MCP smoke passed: auth, 8 tools, city search, confirmation and safety guardrails.");
}

void main().catch((error: unknown) => {
  console.error("MCP smoke failed:", error);
  process.exitCode = 1;
});

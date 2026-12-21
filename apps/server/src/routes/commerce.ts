import { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import {
  addToCart,
  addToCartInputSchema,
  cancelOrder,
  cancelOrderInputSchema,
  getMenu,
  getMenuInputSchema,
  listOrders,
  orderIdInputSchema,
  placeOrder,
  placeOrderInputSchema,
  previewOrder,
  searchRestaurants,
  searchRestaurantsInputSchema,
  trackOrder,
  viewCart,
} from "../services/commerce.js";
import { CommerceError } from "../services/errors.js";

const commerceRouter = Router();
commerceRouter.use(requireAuth);

type AsyncRoute = (req: Request, res: Response) => Promise<void>;

function route(handler: AsyncRoute): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}

function currentUser(req: Request) {
  if (!req.user) {
    throw new CommerceError("Authentication required.", "UNAUTHENTICATED", 401);
  }
  return req.user;
}

commerceRouter.get("/restaurants", route(async (req, res) => {
  const input = parseOrThrow(searchRestaurantsInputSchema, req.query);
  res.json(await searchRestaurants(currentUser(req), input));
}));

commerceRouter.get("/restaurants/:id/menu", route(async (req, res) => {
  const input = parseOrThrow(getMenuInputSchema, {
    ...req.query,
    restaurantId: req.params.id,
  });
  res.json(await getMenu(currentUser(req), input));
}));

commerceRouter.get("/cart", route(async (req, res) => {
  res.json(await viewCart(currentUser(req)));
}));

commerceRouter.post("/cart/items", route(async (req, res) => {
  const input = parseOrThrow(addToCartInputSchema, req.body);
  res.json(await addToCart(currentUser(req), input));
}));

commerceRouter.post("/orders/preview", route(async (req, res) => {
  res.json(await previewOrder(currentUser(req)));
}));

commerceRouter.post("/orders", route(async (req, res) => {
  const input = parseOrThrow(placeOrderInputSchema, req.body);
  res.status(201).json(await placeOrder(currentUser(req), input));
}));

commerceRouter.get("/orders", route(async (req, res) => {
  res.json(await listOrders(currentUser(req)));
}));

commerceRouter.get("/orders/:id/stream", route(async (req, res) => {
  const input = parseOrThrow(orderIdInputSchema, { orderId: req.params.id });
  const user = currentUser(req);
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  let closed = false;
  let sending = false;
  let lastStatus: string | undefined;
  const cleanup = (): void => {
    closed = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => void pushUpdate(), 1500);
  res.on("close", cleanup);

  async function pushUpdate(): Promise<void> {
    if (closed || sending) return;
    sending = true;
    try {
      const state = await trackOrder(user, input);
      if (closed) return;
      if (state.order.status !== lastStatus) {
        lastStatus = state.order.status;
        res.write(`event: status\ndata: ${JSON.stringify(state)}\n\n`);
      } else {
        res.write(": keep-alive\n\n");
      }
      if (state.order.status === "DELIVERED" || state.order.status === "CANCELLED") {
        cleanup();
        res.end();
      }
    } catch (error) {
      if (!closed) {
        const code = error instanceof CommerceError ? error.code : "INTERNAL_ERROR";
        const message = error instanceof CommerceError
          ? error.message
          : "Order tracking failed.";
        res.write(`event: error\ndata: ${JSON.stringify({ code, message })}\n\n`);
        cleanup();
        res.end();
      }
    } finally {
      sending = false;
    }
  }

  void pushUpdate();
}));

commerceRouter.get("/orders/:id", route(async (req, res) => {
  const input = parseOrThrow(orderIdInputSchema, { orderId: req.params.id });
  res.json(await trackOrder(currentUser(req), input));
}));

commerceRouter.post("/orders/:id/cancel", route(async (req, res) => {
  const input = parseOrThrow(cancelOrderInputSchema, {
    ...req.body,
    orderId: req.params.id,
  });
  res.json(await cancelOrder(currentUser(req), input));
}));

const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof CommerceError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: z.prettifyError(error) });
    return;
  }
  next(error);
};
commerceRouter.use(errorHandler);

export default commerceRouter;

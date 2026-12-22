import { z } from "zod";
import { CITIES } from "@/lib/types";

const cityCoordinates: Record<(typeof CITIES)[number], { latitude: number; longitude: number }> = {
  Bengaluru: { latitude: 12.9716, longitude: 77.5946 },
  Mumbai: { latitude: 19.076, longitude: 72.8777 },
  Delhi: { latitude: 28.6139, longitude: 77.209 },
  Hyderabad: { latitude: 17.385, longitude: 78.4867 },
  Chennai: { latitude: 13.0827, longitude: 80.2707 },
  Pune: { latitude: 18.5204, longitude: 73.8567 },
};

const weatherSchema = z.object({
  current: z.object({
    temperature_2m: z.number(),
    apparent_temperature: z.number(),
    precipitation: z.number(),
    weather_code: z.number(),
  }),
});

function weatherLabel(code: number): string {
  if (code >= 95) return "thunderstorms";
  if (code >= 51) return "rain";
  if (code >= 1 && code <= 3) return "cloudy skies";
  return "clear skies";
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const requestedCity = url.searchParams.get("city") ?? "Bengaluru";
  const city = CITIES.find((value) => value.toLowerCase() === requestedCity.toLowerCase()) ?? "Bengaluru";
  const location = cityCoordinates[city];
  try {
    const forecastUrl = new URL("https://api.open-meteo.com/v1/forecast");
    forecastUrl.search = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      current: "temperature_2m,apparent_temperature,precipitation,weather_code",
      timezone: "Asia/Kolkata",
    }).toString();
    const response = await fetch(forecastUrl, { signal: AbortSignal.timeout(3500), cache: "no-store" });
    if (!response.ok) throw new Error(`Weather service returned ${response.status}.`);
    const current = weatherSchema.parse(await response.json()).current;
    const condition = weatherLabel(current.weather_code);
    const suggestion =
      current.precipitation > 0
        ? "Rain outside? A warm, comforting bowl could hit the spot."
        : current.apparent_temperature >= 33
          ? "It’s warm out—something light and cooling might be lovely."
          : current.apparent_temperature <= 19
            ? "A cosy, warming meal sounds just right today."
            : "A fresh local favourite could make a lovely meal.";
    return Response.json({
      city,
      weather: {
        temperature_c: current.temperature_2m,
        feels_like_c: current.apparent_temperature,
        condition,
      },
      suggestion,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({
      city,
      weather: null,
      suggestion: "Tell me what sounds good, and I’ll find a safe favourite nearby.",
    }, { headers: { "Cache-Control": "no-store" } });
  }
}

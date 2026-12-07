/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

// Calls Gemini directly from the browser with a user-supplied key. This app
// is deployed as a static site (GitHub Pages) with no backend, so there is
// nowhere to keep a server-side secret - the key is stored only in this
// browser's localStorage and sent straight to Google's API, the same
// "bring your own key" pattern used by client-only AI playgrounds. It never
// touches any server this project controls.

const LOCAL_STORAGE_KEY = 'grainlink_gemini_api_key';

export function getStoredGeminiKey(): string {
  try {
    return localStorage.getItem(LOCAL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredGeminiKey(key: string): void {
  try {
    if (key) localStorage.setItem(LOCAL_STORAGE_KEY, key);
    else localStorage.removeItem(LOCAL_STORAGE_KEY);
  } catch {
    // ignore - private browsing / blocked storage
  }
}

export interface GeminiSensorParseResult {
  temperatureCount: number;
  moistureCount: number;
}

export class GeminiRequestError extends Error {}

// Returns the parsed counts, null if the message had no identifiable sensor
// request, or throws GeminiRequestError if the call itself failed (bad key,
// network error, rate limit) so the caller can tell "key didn't work" apart
// from "nothing to parse".
export async function parseSensorRequestWithGemini(
  apiKey: string,
  text: string
): Promise<GeminiSensorParseResult | null> {
  const prompt =
    'Extract how many temperature-sensor cables and how many moisture-sensor cables are being requested ' +
    'in this message. Reply with ONLY a JSON object, no other text: ' +
    '{"temperatureCount": <integer>, "moistureCount": <integer>}. Use 0 for a type not mentioned. ' +
    'If the message contains no identifiable sensor-count request at all, reply exactly ' +
    '{"temperatureCount": -1, "moistureCount": -1}.\n\nMessage: ' +
    text;

  let response: Response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      }
    );
  } catch (err) {
    throw new GeminiRequestError('Network error reaching Gemini');
  }

  if (!response.ok) {
    throw new GeminiRequestError(`Gemini request failed (HTTP ${response.status})`);
  }

  const data = await response.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof raw !== 'string') {
    throw new GeminiRequestError('Unexpected response shape from Gemini');
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new GeminiRequestError('Could not parse JSON from Gemini response');
  }

  const temperatureCount = Number(parsed.temperatureCount);
  const moistureCount = Number(parsed.moistureCount);
  if (!Number.isFinite(temperatureCount) || !Number.isFinite(moistureCount)) {
    throw new GeminiRequestError('Malformed counts from Gemini');
  }
  if (temperatureCount < 0 || moistureCount < 0) return null;
  return { temperatureCount, moistureCount };
}

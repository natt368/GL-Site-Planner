/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BinAsset } from '../types';

// Deliberately not using the bin's own auto-generated Center/Radius cable
// COUNTS here - per product direction, the AI Summary only ever acts on
// quantities the user explicitly asks for in chat, never an app-suggested
// default. A "temperature" request always maps to Radius-position cables
// (several readings spread around the grain mass) and a "moisture" request
// to the single Center-position cable - this is shown back to the user in
// the reply so a wrong assumption is obvious and easy to correct.

const WORD_NUMBERS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function extractCount(text: string, keywordPattern: string): number | null {
  const numberWord = Object.keys(WORD_NUMBERS).join('|');
  const re = new RegExp(`(\\d+|${numberWord})\\s*(?:x\\s*)?${keywordPattern}`, 'i');
  const m = text.match(re);
  if (!m) return null;
  const raw = m[1].toLowerCase();
  return /^\d+$/.test(raw) ? parseInt(raw, 10) : WORD_NUMBERS[raw];
}

export interface ParsedSensorRequest {
  temperatureCount: number;
  moistureCount: number;
}

// Local, deterministic parser - no network call, so it works the same in
// dev and in production regardless of whether a Gemini key is configured.
// Handles "3 temperature, 1 moisture", "three temp and one moisture",
// "2x moisture", etc. Returns null if neither keyword is found at all.
export function parseSensorRequest(text: string): ParsedSensorRequest | null {
  const temperatureCount = extractCount(text, 'temp(?:erature)?s?');
  const moistureCount = extractCount(text, 'moist(?:ure)?s?');
  if (temperatureCount === null && moistureCount === null) return null;
  return {
    temperatureCount: temperatureCount ?? 0,
    moistureCount: moistureCount ?? 0,
  };
}

export interface MaterialsBreakdown {
  temperatureCount: number; // = Radius-position cable count
  moistureCount: number; // = Center-position cable count
  radiusCableLengthFt: number;
  junctionBoxes: number;
  linkCables25ft: number;
  linkCables5ft: number;
  brackets2Rib: number;
  brackets4Rib: number;
  warning?: string;
}

export function computeMaterialsForBin(
  bin: Pick<BinAsset, 'radiusCable'>,
  temperatureCount: number,
  moistureCount: number
): MaterialsBreakdown {
  const radiusCableLengthFt = parseFloat(bin.radiusCable || '') || 0;
  const totalCables = temperatureCount + moistureCount;

  let brackets2Rib = 0;
  let brackets4Rib = 0;
  let warning: string | undefined;

  if (temperatureCount > 0) {
    if (radiusCableLengthFt <= 0) {
      warning = "This bin's Radius Cable length isn't set yet - measure it in Cable Lengths first so the correct roof bracket can be picked.";
    } else if (radiusCableLengthFt < 35) {
      brackets2Rib = temperatureCount;
    } else {
      brackets4Rib = temperatureCount;
    }
  }

  return {
    temperatureCount,
    moistureCount,
    radiusCableLengthFt,
    junctionBoxes: totalCables > 0 ? 1 : 0,
    linkCables25ft: temperatureCount,
    linkCables5ft: moistureCount,
    brackets2Rib,
    brackets4Rib,
    warning,
  };
}

export function aggregateMaterials(breakdowns: MaterialsBreakdown[]) {
  return breakdowns.reduce(
    (acc, b) => ({
      junctionBoxes: acc.junctionBoxes + b.junctionBoxes,
      linkCables25ft: acc.linkCables25ft + b.linkCables25ft,
      linkCables5ft: acc.linkCables5ft + b.linkCables5ft,
      brackets2Rib: acc.brackets2Rib + b.brackets2Rib,
      brackets4Rib: acc.brackets4Rib + b.brackets4Rib,
    }),
    { junctionBoxes: 0, linkCables25ft: 0, linkCables5ft: 0, brackets2Rib: 0, brackets4Rib: 0 }
  );
}

// Bundled copies of shared/config/*.json (the backend /v1/config can refresh these at runtime).
import regionsJson from '../../../shared/config/regions.json';
import ispsJson from '../../../shared/config/isps.json';
import citiesJson from '../../../shared/config/cities.json';
import streamingJson from '../../../shared/config/streaming.json';
import type { IspContact, RegionId } from './types';

export interface RegionConfig {
  id: RegionId; name: string; likelyCity: string; lat: number; lon: number; lowPingNote?: string;
  targets: { provider: string; host: string; port: number; city: string; note?: string; verify?: boolean }[];
}
export interface IspConfig {
  id: string; brand: string; asns: number[]; mobile: boolean; tech: string[];
  contacts: IspContact[]; notes: string[];
}
export interface StreamTier { label: string; minMbps: number; recMbps: number }
export interface StreamPlatform { id: string; name: string; source: string; tiers: StreamTier[]; rules?: string[] }

export const REGIONS = regionsJson.regions as RegionConfig[];
export const REGION_LOCK_NOTE: string = regionsJson.regionLockNote;
export const ISPS = ispsJson.isps as IspConfig[];
export const PTA = ispsJson.pta;
export const CITIES: { name: string; lat: number; lon: number }[] = citiesJson.pakistan;
export const DATA_CENTERS: { city: string; lat: number; lon: number }[] = citiesJson.dataCenters;
export const PHYSICS_NOTE: string = citiesJson.physics;
export const STREAMING = streamingJson as {
  headroom: { min: number; max: number; note: string };
  maxAddedLatencyMs: number;
  platforms: StreamPlatform[];
};

export const REGION_NAME: Record<RegionId, string> = Object.fromEntries(
  REGIONS.map((r) => [r.id, r.name]),
) as Record<RegionId, string>;

export const REGION_SHORT: Record<RegionId, string> = {
  me: 'ME', asia: 'Asia', eu: 'EU', krjp: 'KRJP', na: 'NA', sa: 'SA', af: 'Africa',
};

export const ALL_REGIONS: RegionId[] = ['me', 'asia', 'eu', 'krjp', 'na', 'sa', 'af'];

export function ispById(id: string | null | undefined): IspConfig | undefined {
  return id ? ISPS.find((i) => i.id === id) : undefined;
}

/** Great-circle distance in km. */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371;
  const toR = (d: number) => (d * Math.PI) / 180;
  const dLat = toR(b.lat - a.lat);
  const dLon = toR(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Physics minimum round-trip time: distance / 100 km per ms. */
export function physicsMinMs(city: string | null, regionId: RegionId): number | null {
  const c = CITIES.find((x) => x.name === city);
  const r = REGIONS.find((x) => x.id === regionId);
  if (!c || !r) return null;
  return Math.round(distanceKm(c, r) / 100);
}

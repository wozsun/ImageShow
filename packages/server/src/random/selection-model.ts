import {
  brightnesses,
  detectDeviceFromUserAgent,
  devices,
  type Brightness,
  type Device
} from "@imageshow/shared/browser";
import type { ReadyImageCacheItem } from "../images/ready-cache/model.ts";
import type { RandomRequestDevice } from "./query.ts";

export type SelectedReadyImage = ReadyImageCacheItem;

export function resolveCandidateAxes(
  device: RandomRequestDevice,
  brightness: Brightness | null,
  userAgent: string
) {
  const detectedDevice = device === "auto"
    ? detectDeviceFromUserAgent(userAgent)
    : null;
  let deviceCandidates: Device[];
  if (device === "pc" || device === "mb") {
    deviceCandidates = [device];
  } else if (device === "auto" && detectedDevice) {
    deviceCandidates = [detectedDevice];
  } else {
    deviceCandidates = [...devices];
  }
  return {
    deviceCandidates,
    brightnessCandidates: brightness ? [brightness] : [...brightnesses]
  };
}

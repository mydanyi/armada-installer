import type { TranslationKey } from "./i18n";
import type { Inspection, InspectionInfo, InstallMode, Layout, Plan, PowerState, Status } from "./types";

export type PowerGate = "ok" | "battery" | "unknown";

// The backend refuses battery-only installs. A known battery-only reading
// blocks; an unknown reading only warns, because some devices expose no sysfs
// power supply and the backend reports that as null.
export function powerGate(power: PowerState): PowerGate {
  if (power.external_power === true) return "ok";
  if (power.external_power === false) return "battery";
  return "unknown";
}

export function sizeBounds(info: InspectionInfo): { min: number; max: number } {
  // Inverted bounds are reported as-is: the slider helper stays usable, but
  // isSizeValid refuses such a range so it can never enable an install.
  const max = typeof info.android_max_gib === "number" ? info.android_max_gib : 0;
  const min = typeof info.android_min_gib === "number" ? info.android_min_gib : 0;
  return { min, max };
}

// Slider start value: min(max(32, min), max).
export function defaultSizeFor(info: InspectionInfo): number {
  const { min, max } = sizeBounds(info);
  return Math.min(Math.max(32, min), max);
}

export function clampSize(value: number, info: InspectionInfo): number {
  const { min, max } = sizeBounds(info);
  if (!Number.isFinite(value)) return defaultSizeFor(info);
  return Math.min(Math.max(Math.round(value), min), max);
}

export function isSizeValid(value: number, info: InspectionInfo): boolean {
  const { min, max } = sizeBounds(info);
  return Number.isInteger(value) && Number.isInteger(min) && Number.isInteger(max)
    && max > 0 && min <= max && value >= min && value <= max;
}

export function remainingLinuxGib(info: InspectionInfo, androidGib: number, repartition = false): number | null {
  if (info.mode === "occupied" && !repartition) {
    return typeof info.linux_gib === "number" ? info.linux_gib : null;
  }
  const total = repartition ? info.allocation_gib : info.android_current_gib;
  return (info.mode === "fresh" || (info.mode === "occupied" && repartition)) && typeof total === "number"
    ? Math.max(0, total - androidGib)
    : null;
}

export function isInstallableLayout(layout: Layout): layout is "fresh" | "occupied" {
  return layout === "fresh" || layout === "occupied";
}

export function erasesAndroidData(mode: Layout | InstallMode): boolean {
  return mode === "fresh" || mode === "repartition";
}

export function installBlockCode(inspection: Inspection): string | null {
  if (!inspection.can_install) return inspection.reason || "installer_unavailable";
  if (!isInstallableLayout(inspection.layout)) return "installer_unavailable";
  return null;
}

// Review needs a known task status: only a known idle unit, or a retry the
// user explicitly requested after a real failure, may proceed. A null or
// unreadable status, a running/succeeded unit, and known battery-only power all
// block. Unknown power only warns, so it stays reviewable.
export function canReviewInstall(
  inspection: Inspection,
  status: Status | null = null,
  statusError = false,
  retryRequested = false,
): boolean {
  if (!inspection.can_install) return false;
  if (!isInstallableLayout(inspection.layout)) return false;
  if (powerGate(inspection.power) === "battery") return false;
  if (statusError || status === null) return false;
  if (status.state === "idle") return true;
  if (status.state === "failed" && retryRequested) return true;
  return false;
}

// Facts the final confirmation must show, taken from the returned plan rather
// than the stale inspection. partition_names is one raw CLI string.
export function confirmationFacts(plan: Plan): {
  layout: InstallMode;
  device: string;
  androidGib: number;
  linuxGib: number | null;
  partitions: string | null;
  powerUnknown: boolean;
  erasesAndroid: boolean;
} {
  const layout = plan.mode === "occupied" || plan.mode === "repartition" ? plan.mode : "fresh";
  return {
    layout,
    device: plan.device,
    androidGib: plan.android_gib,
    linuxGib: typeof plan.linux_gib === "number" ? plan.linux_gib : null,
    partitions: typeof plan.partition_names === "string" && plan.partition_names.length > 0
      ? plan.partition_names
      : null,
    powerUnknown: powerGate(plan.power) !== "ok",
    erasesAndroid: erasesAndroidData(layout),
  };
}

export function confirmationSpec(layout: InstallMode): {
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  eraseKey: TranslationKey;
} {
  return {
    titleKey: `confirm.title.${layout}`,
    descriptionKey: `confirm.description.${layout}`,
    eraseKey: `confirm.eraseScope.${layout}`,
  };
}

function supportsAllocation(inspection: Inspection): boolean {
  const { layout, info } = inspection;
  return layout === "fresh" || (layout === "occupied" && Number.isInteger(info.allocation_gib));
}

export function canShowAllocation(inspection: Inspection | null, detecting: boolean): boolean {
  if (!inspection || detecting || !inspection.can_install || !supportsAllocation(inspection)) return false;
  if (powerGate(inspection.power) !== "ok") return false;
  const { min, max } = sizeBounds(inspection.info);
  return Number.isInteger(min) && Number.isInteger(max) && min > 0 && max > 0 && min <= max;
}

// Same target means the same disk and the same known partition table. A
// missing fingerprint never establishes identity, so a fresh or cleared table
// counts as a new target.
function sameAllocationTarget(previous: Inspection | null, next: Inspection): boolean {
  if (!previous) return false;
  if (previous.layout !== next.layout || !supportsAllocation(previous)) return false;
  const before = previous.info.table_fingerprint;
  const after = next.info.table_fingerprint;
  if (!before || !after) return false;
  return previous.info.device === next.info.device && before === after;
}

export function nextAndroidSize(previous: Inspection | null, next: Inspection, selected: number): number {
  if (!supportsAllocation(next)) return 32;
  if (sameAllocationTarget(previous, next)) return clampSize(selected, next.info);
  return next.layout === "occupied" && typeof next.info.android_gib === "number"
    ? clampSize(next.info.android_gib, next.info)
    : defaultSizeFor(next.info);
}

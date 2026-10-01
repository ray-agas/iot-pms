import type { DeviceKind } from "@/server/domain/models";

// Device registry vocabulary (plan F7), shared by the server and the Manage page.
// The bed is not a role: it is the "bed" access point, made of a keypad and a switch (contract §4.1).

export type DeviceRole = "door_lock" | "keypad" | "switch" | "bridge";

export const DEVICE_ROLES: Record<DeviceRole, string> = {
  door_lock: "Door lock",
  keypad: "Keypad",
  switch: "Switch",
  bridge: "Bridge",
};

export function defaultRole(kind: DeviceKind): DeviceRole {
  if (kind === "bridge" || kind === "keypad" || kind === "switch") return kind;
  return "door_lock";
}

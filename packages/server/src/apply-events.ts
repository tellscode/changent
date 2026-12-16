export type ApplyTriggerEvent =
  | { type: 'item.versioned'; itemId: string }
  | { type: 'credential.changed'; name: string }
  | { type: 'current.changed'; projectId: string }
  | { type: 'auto_apply_enabled'; projectId: string };

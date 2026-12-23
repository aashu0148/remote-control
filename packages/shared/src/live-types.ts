import { z } from 'zod';

export const ModelSpeedModeSchema = z.enum(['fast', 'balanced', 'deep']);
export type ModelSpeedMode = z.infer<typeof ModelSpeedModeSchema>;

export const ActionSpeedModeSchema = z.enum(['fast', 'balanced', 'deliberate']);
export type ActionSpeedMode = z.infer<typeof ActionSpeedModeSchema>;

export const LiveConfigSchema = z.object({
  modelSpeed: ModelSpeedModeSchema.default('balanced'),
  fastModel: z.string().default('sonnet'),
  actionSpeed: ActionSpeedModeSchema.default('balanced'),
  verifyUiDelta: z.boolean().default(true),
  annotationsEnabled: z.boolean().default(true),
  handsFreeVoice: z.boolean().default(false),
});
export type LiveConfig = z.infer<typeof LiveConfigSchema>;

export const UiActionDeltaSchema = z.object({
  uiChanged: z.boolean(),
  lumaChangedCells: z.number().int().nonnegative().default(0),
  focusChanged: z.boolean().default(false),
  dialogDelta: z.number().int().default(0),
  windowCountDelta: z.number().int().default(0),
  settleMs: z.number().int().nonnegative().default(0),
  retriedWithMouse: z.boolean().optional(),
});
export type UiActionDelta = z.infer<typeof UiActionDeltaSchema>;

export const OverlayColorSchema = z.enum(['amber', 'cyan', 'emerald', 'rose']);
export type OverlayColor = z.infer<typeof OverlayColorSchema>;

export const OverlayKindSchema = z.enum(['box', 'circle', 'pointer', 'callout', 'cursor_pulse']);
export type OverlayKind = z.infer<typeof OverlayKindSchema>;

export const OverlayAnnotationSchema = z.object({
  id: z.string(),
  kind: OverlayKindSchema,
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  label: z.string().optional(),
  color: OverlayColorSchema.default('amber'),
  windowId: z.string().optional(),
  screenWidth: z.number().positive().default(1440),
  screenHeight: z.number().positive().default(900),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type OverlayAnnotation = z.infer<typeof OverlayAnnotationSchema>;

export const OverlayAnnotationInputSchema = z.object({
  id: z.string().optional(),
  kind: OverlayKindSchema.default('callout'),
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  label: z.string().max(240).optional(),
  color: OverlayColorSchema.optional(),
  windowId: z.string().optional(),
  screenWidth: z.number().positive().optional(),
  screenHeight: z.number().positive().optional(),
  ttlMs: z.number().int().min(300).max(300_000).optional(),
});
export type OverlayAnnotationInput = z.infer<typeof OverlayAnnotationInputSchema>;

export const PerceptionMarkSchema = z.object({
  id: z.number().int().positive(),
  source: z.enum(['ax', 'ocr']),
  role: z.string(),
  label: z.string(),
  x: z.number(),
  y: z.number(),
  bounds: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  enabled: z.boolean().default(true),
});
export type PerceptionMark = z.infer<typeof PerceptionMarkSchema>;

export const PerceptionSnapshotSchema = z.object({
  ok: z.boolean(),
  capturedAt: z.string(),
  pid: z.number().int(),
  app: z.string(),
  windowId: z.string().optional(),
  windowTitle: z.string().optional(),
  imagePath: z.string(),
  imageWidth: z.number().int().nonnegative(),
  imageHeight: z.number().int().nonnegative(),
  logicalFrame: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  marks: z.array(PerceptionMarkSchema),
  error: z.string().optional(),
});
export type PerceptionSnapshot = z.infer<typeof PerceptionSnapshotSchema>;

export const BatchReadOptionsSchema = z.union([
  z.boolean(),
  z.object({
    label: z.string().optional(),
    maxChars: z.number().int().min(20).max(24000).optional(),
  }),
]);
export type BatchReadOptions = z.infer<typeof BatchReadOptionsSchema>;

export const BatchInspectOptionsSchema = z.union([
  z.boolean(),
  z.object({
    all: z.boolean().optional(),
    maxElements: z.number().int().min(1).max(400).optional(),
  }),
]);
export type BatchInspectOptions = z.infer<typeof BatchInspectOptionsSchema>;

export const BatchChromeStepSchema = z.object({
  op: z.enum(['open', 'goto', 'js', 'read', 'close', 'front', 'list-tabs']),
  url: z.string().optional(),
  tabId: z.string().optional(),
  code: z.string().optional(),
  foreground: z.boolean().optional(),
  read: z.boolean().optional(),
  label: z.string().optional(),
});
export type BatchChromeStep = z.infer<typeof BatchChromeStepSchema>;

export const BatchActionStepSchema = z.object({
  openApp: z
    .union([
      z.string(),
      z.object({
        app: z.string(),
        target: z.string().optional(),
        background: z.boolean().optional(),
      }),
    ])
    .optional(),
  closeApp: z
    .union([
      z.string(),
      z.object({
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
      }),
    ])
    .optional(),
  switchWindow: z.string().optional(),
  chrome: BatchChromeStepSchema.optional(),
  mark: z.number().int().positive().optional(),
  ax: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  clickElement: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  sequence: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).min(1).max(60).optional(),
  click: z
    .object({
      x: z.number(),
      y: z.number(),
      double: z.boolean().optional(),
      right: z.boolean().optional(),
    })
    .optional(),
  focus: z.boolean().optional(),
  type: z.string().optional(),
  enter: z.boolean().optional(),
  hotkey: z.string().optional(),
  menu: z.string().optional(),
  read: BatchReadOptionsSchema.optional(),
  inspect: BatchInspectOptionsSchema.optional(),
  waitMs: z.number().int().min(0).max(5000).optional(),
  pid: z.number().int().positive().optional(),
  windowId: z.string().optional(),
});
export type BatchActionStep = z.infer<typeof BatchActionStepSchema>;

export const BatchReadingSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  label: z.string().optional(),
  text: z.string(),
  windowTitle: z.string().optional(),
});
export type BatchReading = z.infer<typeof BatchReadingSchema>;

export const BatchActionStepOutcomeSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  ok: z.boolean(),
  action: z.string(),
  detail: z.string().optional(),
  text: z.string().optional(),
  elements: z.array(z.record(z.string(), z.unknown())).optional(),
  delta: UiActionDeltaSchema.optional(),
  abortedReason: z.string().optional(),
});
export type BatchActionStepOutcome = z.infer<typeof BatchActionStepOutcomeSchema>;

export const BatchActionResultSchema = z.object({
  ok: z.boolean(),
  completedCount: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  abortedEarly: z.boolean(),
  abortedReason: z.string().optional(),
  outcomes: z.array(BatchActionStepOutcomeSchema),
  readings: z.array(BatchReadingSchema).optional(),
  durationMs: z.number().int().nonnegative(),
});
export type BatchActionResult = z.infer<typeof BatchActionResultSchema>;

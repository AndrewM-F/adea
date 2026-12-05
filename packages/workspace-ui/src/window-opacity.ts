/**
 * Appearance › Window Opacity, the renderer's half. The desktop shell fades the whole window
 * (`window_opacity_snapshot`, `window-opacity-changed`, apps/desktop/shell/src/window-opacity.ts)
 * and reports the desktop's own choice where it keeps one (Omarchy's Window Opacity). This module
 * keeps that report for the Appearance row and turns a pick into the stored `windowOpacity`
 * preference: picking the level the desktop already has goes back to following it, so there is
 * no separate "System" option and a later change in Omarchy's menu reaches Adea again.
 */
import { createSignal } from 'solid-js'

export const WINDOW_OPACITIES = ['opaque', 'transparent', 'glassy'] as const

/** Transparent's focused opacity: Omarchy's own, and the slider's range. */
export const OMARCHY_TRANSPARENCY = 0.985
export const WINDOW_TRANSPARENCY_MIN = 0.5
export const WINDOW_TRANSPARENCY_MAX = 1
/** Glass's opacity over the blur: Omarchy's Glassy, and the slider's range. */
export const OMARCHY_GLASS = 0.75
export const WINDOW_GLASS_MIN = 0.3
export const WINDOW_GLASS_MAX = 1
export type WindowOpacity = (typeof WINDOW_OPACITIES)[number]
export type WindowOpacityChoice = 'system' | WindowOpacity

/** The shell's report, as `apps/desktop/shell/src/window-opacity.ts` sends it. */
export type WindowOpacitySnapshot = Readonly<{
  choice: WindowOpacityChoice
  system: WindowOpacity | null
  systemSource: 'omarchy' | null
  effective: WindowOpacity
  /** Transparent's focused opacity (Omarchy's 0.985 until the slider moves). */
  transparency: number
  /** Glass's opacity over the blur (Omarchy's 0.75 until the slider moves). */
  glass: number
  available: boolean
}>

/**
 * Persists a pick as the `windowOpacity` preference, and the Transparent slider as
 * `windowTransparency` (null: Omarchy's own); the shell applies each once saved.
 */
export type WindowOpacityService = Readonly<{
  save(choice: WindowOpacityChoice): void
  saveTransparency?(value: number | null): void
  saveGlass?(value: number | null): void
}>

/** A stored Transparent strength, or null (Omarchy's own) when absent or out of range. */
export function normalizeWindowTransparency(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < WINDOW_TRANSPARENCY_MIN || value > WINDOW_TRANSPARENCY_MAX) return null
  return Math.round(value * 1000) / 1000
}

/** A stored Glass strength, or null (Omarchy's 0.75) when absent or out of range. */
export function normalizeWindowGlass(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < WINDOW_GLASS_MIN || value > WINDOW_GLASS_MAX) return null
  return Math.round(value * 1000) / 1000
}

export function isWindowOpacity(value: unknown): value is WindowOpacity {
  return (WINDOW_OPACITIES as readonly unknown[]).includes(value)
}

export function isWindowOpacityChoice(value: unknown): value is WindowOpacityChoice {
  return value === 'system' || isWindowOpacity(value)
}

export function normalizeWindowOpacitySnapshot(value: unknown): WindowOpacitySnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (
    !isWindowOpacityChoice(record.choice) ||
    !(record.system === null || isWindowOpacity(record.system)) ||
    !(record.systemSource === null || record.systemSource === 'omarchy') ||
    !isWindowOpacity(record.effective) ||
    typeof record.available !== 'boolean'
  )
    return undefined
  return Object.freeze({
    choice: record.choice,
    system: record.system,
    systemSource: record.systemSource,
    effective: record.effective,
    // A shell that predates the slider reports none: it fades Transparent at Omarchy's level.
    transparency: normalizeWindowTransparency(record.transparency) ?? OMARCHY_TRANSPARENCY,
    glass: normalizeWindowGlass(record.glass) ?? OMARCHY_GLASS,
    available: record.available,
  })
}

const [snapshot, setSnapshot] = createSignal<WindowOpacitySnapshot | undefined>()
let service: WindowOpacityService | undefined

/** The latest report; undefined until the shell answers, and on the web lane. */
export function windowOpacitySnapshot(): WindowOpacitySnapshot | undefined {
  return snapshot()
}

/** Takes the shell's snapshot or change event; anything malformed is ignored. */
export function reportWindowOpacity(value: unknown): void {
  const next = normalizeWindowOpacitySnapshot(value)
  if (next) setSnapshot(next)
}

/** The desktop registers how a pick is saved; elsewhere the row is never offered. */
export function registerWindowOpacityService(next: WindowOpacityService | undefined): void {
  service = next
}

/** What storing `level` means: the desktop's own level goes back to following it. */
export function windowOpacityChoiceFor(
  level: WindowOpacity,
  current: WindowOpacitySnapshot | undefined
): WindowOpacityChoice {
  return current?.system === level ? 'system' : level
}

/** The Appearance row's pick: shown at once, saved, then confirmed by the shell's next report. */
export function chooseWindowOpacity(level: WindowOpacity): void {
  const current = snapshot()
  if (!current || !service) return
  const choice = windowOpacityChoiceFor(level, current)
  setSnapshot(Object.freeze({ ...current, choice, effective: level }))
  service.save(choice)
}

/**
 * The Transparent slider: the focused window's opacity, shown at once and saved (the shell fades
 * the window as each save lands). Omarchy's own level is stored as null, so it stays the default.
 */
export function chooseWindowTransparency(value: number): void {
  const current = snapshot()
  const normalized = normalizeWindowTransparency(value)
  if (!current || !service?.saveTransparency || normalized === null) return
  setSnapshot(Object.freeze({ ...current, transparency: normalized }))
  service.saveTransparency(normalized === OMARCHY_TRANSPARENCY ? null : normalized)
}

/** The Glass slider: like Transparent's, stored as `windowGlass` (null: Omarchy's 0.75). */
export function chooseWindowGlass(value: number): void {
  const current = snapshot()
  const normalized = normalizeWindowGlass(value)
  if (!current || !service?.saveGlass || normalized === null) return
  setSnapshot(Object.freeze({ ...current, glass: normalized }))
  service.saveGlass(normalized === OMARCHY_GLASS ? null : normalized)
}

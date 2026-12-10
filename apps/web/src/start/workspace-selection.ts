export interface WorkspaceSelection {
  readonly virtual: boolean
  readonly dev: boolean
  readonly roomDesigner: boolean
  readonly characterDesigner: boolean
  readonly character: string | undefined
  readonly cameraViewMode: 'perspective' | 'orthographic' | undefined
}

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

export function workspaceSelection(params: Record<string, string | string[]>): WorkspaceSelection {
  const room = first(params.roomDesigner)
  const characterDesigner = first(params.characterDesigner)
  const camera = first(params.camera)
  return {
    dev: first(params.view) === 'dev',
    virtual:
      first(params.view) === 'virtual' ||
      (room !== undefined && room !== '0') ||
      (characterDesigner !== undefined && characterDesigner !== '0'),
    roomDesigner: room !== undefined && room !== '0',
    characterDesigner: characterDesigner !== undefined && characterDesigner !== '0',
    character: first(params.character),
    cameraViewMode: camera === 'perspective' || camera === 'orthographic' ? camera : undefined,
  }
}

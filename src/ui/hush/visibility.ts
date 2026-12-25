let active = false
let stockExportRendering = false

export const hushPresentationIsActive = (): boolean => active

export const setHushPresentation = (next: boolean): void => {
  active = next
}

export const hushStockExportRenderingIsActive = (): boolean => stockExportRendering

export const setHushStockExportRendering = (next: boolean): void => {
  stockExportRendering = next
}

export const hushHidesTranscriptChrome = (): boolean => active && !stockExportRendering

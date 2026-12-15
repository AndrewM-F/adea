// Window capture review (adea#406). The desktop host loads this lazily when a capture arrives.
export { WindowCaptureReview } from './review'
export {
  captureContextNote,
  captureFileName,
  captureSummary,
  captureTarget,
  type WindowCaptureImage,
  type WindowCaptureMetadata,
  type WindowCaptureReviewService,
} from './model'

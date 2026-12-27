import { nativeImage, type NativeImage } from 'electron'
import { getAppWindowIcon } from '../appIcon'

/**
 * Monochrome BotArk bot-head template silhouettes (18px + 36px @2x, black with
 * alpha) derived from `build/icon.png`. Embedded so packaged builds get a crisp
 * macOS menu-bar template image without extra resource plumbing; Windows and
 * Linux tray icons are resized directly from the shipped `build/icon.png`.
 */
const TEMPLATE_PNG_18_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAABaUlEQVR42o2UvS8EURTFfzO7m5VQ0ElIfBRa0ahIRBAdf4QoJFoaFY2aQqkXCRqdTqXVIqIYxBIfifjYndGcnZydXZu5yc3c+94955733rwHjVYgvzXUBpk4ATqAYaD0D8EvcAt8GiYlCBWvAjeabOd3wJowIRAEklgDtoF1TZ4D1wZ09YPAlOI9YMWXOSbAG7CQY3/mgIowkz6xCcQmt2QKinJsDmBZmB2soE/AE1tqF1BWZ4AeAT9UcypMP7bJdauKJAGOgUugUw0vgDNhaqpNrZghCuw7BPSKKAYGgHctrZr5dZoUuSWZPJYHrYrDNiQPUvCj/AV4Ut5kxRbEdfJFbeqr8lE7iDArop7cq+u85Jes+5I8lsqy4llhIicc1+AzMGPHHdnfHWkMYMKaT2dv8a6BjoADxV/yRGOHVrfvHH5pN4DHHJe2AmyJIL202WekGxjRXhTsuBNt9DdwpVPM91jleNhSIX8p1G4XPc+4wAAAAABJRU5ErkJggg=='
const TEMPLATE_PNG_36_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAADZ0lEQVR42s2Yu2sVURCHv929V0TFRg2KD2IKE0UbTWzsgkQrCwvBRrHxP7AQOwsbFXxBtEggjRBREHxFsBG0ENJYGEUEC2PER0QxhOS+1mZGJuPZZDf3BnLgcHbPY2Z25jdzZhaWWYsK7IsL7PctBRoyNtViIGmhAhKhuSgNJUBdnjcAu4AtQKmAplKgBkwAY8DXAO3c5gHoAW4Dk0K8mf4TuAscMHyiIsKcl69QghVgRsYifQaYdcJdzIPLyOBlUA7WA8Sa6bPmI4eN+f4JVXIArgNngFNAVeZWAFPAHWAE+GSI5tH2VuAgcBxYK2crwDHgA3AuhCk1U4eouCYCpcBzYEcLPKxDPigV2jUJBXucDHM0dVkOzMj4Alhp9iSL7CXDdMTxGDCmm4P2EvDeYOcP0B4w7WKb0mgDfhizTwCrbBhSVbU70A3MI0y8QIDLWldal4zpGsBuPWfdbr0AuCHvDzNcMpY9jRzrcSBQRsATB/42fY4zCAKMG3e1hxviOTsDnqbrncD2gNBK77OMcRbzrLDvr5IUOCrXwBvggrvzUuCsrI8BJ2UuWYD2f4wAug2gU3m36yr8Kxe9Nxhaa4BfZv2tcxyl0SnaU169yqtUMIVQwfS5ZsICgkEbNFWQNO+FXGoyj4qc+tO8l+Z87rmsWtxEBkjAFJFbW1KBQozLEky1VQQG3nTRUgp0TSJsBNwEvhm3nwJuGIGvmniTFslzQ27f4y89I1QXsN/NW410m1s8Ciigq4jba8jfDIwGIm0MvHNeWnfCj7prxAu+Sca61559mZS4ogIczlCzClyS/TUTCPW9FBDGYu+Qm58MYaMsGZya7bdoKRSvrNCDwEvpgzIXArKmqusEd1qnfQFW+zPK8LpLnp4Zu5dNshUD/fPkzv1Gi4mc1Xbf8RgKYHXOHVNxKexjqcds6zP5TNWYqmrO9bkzG4F77lwK7LUCJQasCfBd1NYrDJB8+oQQ1K89IvVVajQWO9yMizn2AaeBW+J9ddlTlpR5KKtwtGXQsAFpqAyq5Sh5ahllkM4/MDl3tFDpEgNXHDEt+KrOPFld98wavFiMlYtUr7qpF3gETLegSJwGnhovDF4peX82tEvk3WY8Msp5AdckZX0NfHTxL23575NW/96JChCKmvxhlQYi9/JvfwGPc2mQvbd/4AAAAABJRU5ErkJggg=='

export const TRAY_ICON_SIZES = {
  darwin: 18,
  win32: 16,
  linux: 22
} as const

export function trayIconPointSize(platform: NodeJS.Platform | string): number {
  if (platform === 'darwin') return TRAY_ICON_SIZES.darwin
  if (platform === 'win32') return TRAY_ICON_SIZES.win32
  return TRAY_ICON_SIZES.linux
}

type NativeImageApi = typeof nativeImage | undefined

function getNativeImageApi(): NativeImageApi {
  try {
    return nativeImage
  } catch {
    return undefined
  }
}

function isUsableImage(image: NativeImage | undefined): image is NativeImage {
  if (!image) return false
  try {
    return typeof image.isEmpty !== 'function' || !image.isEmpty()
  } catch {
    return false
  }
}

function buildMacTemplateIcon(api: NativeImageApi): NativeImage | undefined {
  if (!api) return undefined
  const png1x = Buffer.from(TEMPLATE_PNG_18_BASE64, 'base64')
  const png2x = Buffer.from(TEMPLATE_PNG_36_BASE64, 'base64')
  try {
    if (typeof api.createEmpty === 'function') {
      const image = api.createEmpty()
      if (typeof image.addRepresentation === 'function') {
        image.addRepresentation({ scaleFactor: 1, width: 18, height: 18, buffer: png1x })
        image.addRepresentation({ scaleFactor: 2, width: 36, height: 36, buffer: png2x })
      }
      if (isUsableImage(image)) {
        image.setTemplateImage?.(true)
        return image
      }
    }
  } catch {
    /* fall through to single-representation decode */
  }
  try {
    if (typeof api.createFromBuffer === 'function') {
      const image = api.createFromBuffer(png2x, { width: 18, height: 18, scaleFactor: 2 })
      if (isUsableImage(image)) {
        image.setTemplateImage?.(true)
        return image
      }
    }
  } catch {
    /* fall through */
  }
  return undefined
}

function buildScaledAppIcon(api: NativeImageApi, pointSize: number): NativeImage | string | undefined {
  const base = getAppWindowIcon()
  if (!base) return undefined
  if (typeof base === 'string') return base
  if (typeof base.resize !== 'function') return base
  try {
    const oneX = base.resize({ width: pointSize, height: pointSize, quality: 'best' })
    if (!isUsableImage(oneX)) return undefined
    if (api && typeof api.createEmpty === 'function' && typeof oneX.toPNG === 'function') {
      try {
        const combined = api.createEmpty()
        combined.addRepresentation({ scaleFactor: 1, width: pointSize, height: pointSize, buffer: oneX.toPNG() })
        const twoX = base.resize({ width: pointSize * 2, height: pointSize * 2, quality: 'best' })
        if (isUsableImage(twoX) && typeof twoX.toPNG === 'function') {
          combined.addRepresentation({
            scaleFactor: 2,
            width: pointSize * 2,
            height: pointSize * 2,
            buffer: twoX.toPNG()
          })
        }
        if (isUsableImage(combined)) return combined
      } catch {
        /* fall back to the single-scale resize */
      }
    }
    return oneX
  } catch {
    return undefined
  }
}

/**
 * Resolve the tray icon for the current platform:
 * - macOS: 18px (+ 36px @2x) monochrome template image adapting to light/dark menu bar
 * - Windows: 16px (+ 32px @2x) resized from `build/icon.png`
 * - Linux / others: 22px (+ 44px @2x) resized from `build/icon.png`
 */
export function getTrayIcon(platform: NodeJS.Platform | string = process.platform): NativeImage | string | undefined {
  const api = getNativeImageApi()
  if (platform === 'darwin') {
    const template = buildMacTemplateIcon(api)
    if (template) return template
  }
  return buildScaledAppIcon(api, trayIconPointSize(platform))
}

// Inject the bundled encoder here, keeping its UMD exports out of the page.
globalThis.mobileQrSvg = (function (define, exports) {
  /* qrcode-generator */
  qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8']
  return function mobileQrSvg(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 512 ||
        /[\u0000-\u0020\u007f]/.test(url)) throw Error('无效的手机配对地址')
    const code = qrcode(0, 'M')
    code.addData(url, 'Byte')
    code.make()
    // Only fixed attributes and module coordinates enter the SVG. Keep the
    // default four-module white border on every side, including in dark mode.
    const cellSize = 5
    return code.createSvgTag({cellSize, title:'手机配对二维码'})
      // AppKit can rasterize a 100% background as just 100 SVG units.
      .replaceAll('100%', String((code.getModuleCount() + 8) * cellSize))
      .replace('<svg ', '<svg shape-rendering="crispEdges" ')
  }
})()

export const png={name:'image-1.png',mimeType:'image/png',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
export function jpeg(size=16) {
  const bytes=Buffer.alloc(size)
  bytes.set([255,216,255])
  bytes.set([255,217],size-2)
  return {name:'image-2.jpg',mimeType:'image/jpeg',dataUrl:'data:image/jpeg;base64,'+bytes.toString('base64')}
}
export const gif={name:'fixture.gif',mimeType:'image/gif',
  dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='}
export const webp={name:'fixture.webp',mimeType:'image/webp',
  dataUrl:'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'}

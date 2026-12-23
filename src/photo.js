const FIT_ERROR =
  'Couldn’t fit this image within 5 MiB. Choose a smaller still image or resize it and try again.';
const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

function stillPng(data) {
  for (let offset = 8; offset + 12 <= data.byteLength; ) {
    const size = data.getUint32(offset);
    const chunk = data.getUint32(offset + 4);
    offset += size + 12;
    if (offset > data.byteLength) return false;
    // APNG animation control, frame control and frame data.
    if (chunk === 0x6163544c || chunk === 0x6663544c || chunk === 0x66644154)
      return false;
    if (chunk === 0x49454e44) return size === 0; // IEND
  }
  return false;
}

function stillWebp(data) {
  const end = data.getUint32(4, true) + 8;
  if (end < 20 || end > data.byteLength) return false;
  let offset = 12;
  while (offset + 8 <= end) {
    const chunk = data.getUint32(offset);
    const size = data.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > end) return false;
    if (chunk === 0x414e494d || chunk === 0x414e4d46) return false; // ANIM, ANMF
    if (chunk === 0x56503858 && (!size || data.getUint8(start) & 2))
      return false; // VP8X animation flag
  }
  return offset === end;
}

function stillGif(data) {
  const colorTable = flags => (flags & 128 ? 3 << ((flags & 7) + 1) : 0);
  const end = data.byteLength;
  let offset = 13 + colorTable(data.getUint8(10));
  let frames = 0;
  while (offset < end) {
    const block = data.getUint8(offset++);
    if (block === 0x3b) return frames === 1; // Trailer
    if (block === 0x2c) {
      // Image descriptor
      if (++frames > 1 || offset + 9 >= end) return false;
      offset += 10 + colorTable(data.getUint8(offset + 8));
    } else if (block === 0x21) {
      // Extension; plain text can render a frame.
      if (offset >= end || data.getUint8(offset++) === 1) return false;
    } else return false;
    // Both image data and extensions use size-prefixed sub-blocks.
    while (offset < end) {
      const size = data.getUint8(offset++);
      if (!size) break;
      offset += size;
    }
  }
  return false;
}

async function stillEncoding(file) {
  // Sniff bytes rather than trusting a renamed animation's MIME metadata.
  const header = new DataView(await file.slice(0, 12).arrayBuffer());
  if (header.getUint16(0) === 0xffd8) return 'image/jpeg';
  const signature = header.getUint32(0);
  if (signature === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a)
    return stillPng(new DataView(await file.arrayBuffer())) && 'image/webp';
  if (signature === 0x52494646 && header.getUint32(8) === 0x57454250)
    return stillWebp(new DataView(await file.arrayBuffer())) && 'image/webp';
  if (
    signature === 0x47494638 &&
    (header.getUint16(4) === 0x3761 || header.getUint16(4) === 0x3961)
  )
    return stillGif(new DataView(await file.arrayBuffer())) && 'image/webp';
  return false;
}

export async function fitPhoto(file, maxBytes) {
  if (file.size <= maxBytes) return file;
  let bitmap, canvas;
  try {
    const type = await stillEncoding(file);
    if (!type) throw new Error('Not a supported still image');
    bitmap = await createImageBitmap(file, {imageOrientation: 'from-image'});
    canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    let scale = Math.min(1, 3072 / Math.max(bitmap.width, bitmap.height));
    for (let attempt = 0; attempt < 5; attempt++) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve =>
        canvas.toBlob(resolve, type, 0.9)
      );
      if (!blob?.size || !Object.hasOwn(EXTENSIONS, blob.type)) break;
      // Canvas may return PNG if it can't encode WebP. Name the actual bytes.
      if (blob.size <= maxBytes) {
        const name = file.name.replace(/\.[^.]+$/, '') || 'photo';
        return new File([blob], `${name}.${EXTENSIONS[blob.type]}`, {
          type: blob.type,
          lastModified: file.lastModified
        });
      }
      scale *= Math.min(0.9, 0.95 * Math.sqrt(maxBytes / blob.size));
    }
  } catch (cause) {
    throw new Error(FIT_ERROR, {cause});
  } finally {
    bitmap?.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
  throw new Error(FIT_ERROR);
}

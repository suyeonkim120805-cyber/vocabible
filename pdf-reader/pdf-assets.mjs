const pdfAsset = path => new URL(`vendor/pdf/${path}`, import.meta.url);
let characterMaps;

async function request(url) {
  const result = await fetch(url);
  if (!result.ok) throw new Error(`Could not load PDF asset: ${url}`);
  return result;
}

async function loadCharacterMaps() {
  const [locations, buffer] = await Promise.all([
    request(pdfAsset('cmaps.json')).then(result => result.json()),
    request(pdfAsset('cmaps.bin')).then(result => result.arrayBuffer())
  ]);
  return {locations, buffer};
}

export class PackedPdfAssets {
  constructor({standardFontDataUrl, wasmUrl}) {
    this.standardFontDataUrl = standardFontDataUrl;
    this.wasmUrl = wasmUrl;
  }

  async fetch({kind, filename}) {
    if (kind === 'cMapUrl') {
      characterMaps ??= loadCharacterMaps().catch(error => {
        characterMaps = undefined;
        throw error;
      });
      const {locations, buffer} = await characterMaps;
      if (!Object.hasOwn(locations, filename)) throw new Error(`Unknown PDF character map: ${filename}`);
      const [offset, size] = locations[filename];
      return new Uint8Array(buffer.slice(offset, offset + size));
    }
    const base = kind === 'standardFontDataUrl' ? this.standardFontDataUrl
      : kind === 'wasmUrl' ? this.wasmUrl : undefined;
    if (!base || !/^[\w.-]+$/.test(filename)) throw new Error(`Unknown PDF asset: ${kind}`);
    const result = await request(new URL(filename, base));
    return new Uint8Array(await result.arrayBuffer());
  }
}

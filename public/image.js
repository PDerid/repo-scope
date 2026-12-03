const types = new Map(Object.entries({
  png: 'image/png', apng: 'image/apng', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  ico: 'image/x-icon', svg: 'image/svg+xml',
}));

export const svgType = 'image/svg+xml';
const audioTypes = new Map(Object.entries({
  mp3: 'audio/mpeg', wav: 'audio/wav', wave: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', weba: 'audio/webm',
}));
const extension = (path) => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
export const imageType = (path) => types.get(extension(path));
export const audioType = (path) => audioTypes.get(extension(path));

// Only static branding is shared. A launch never inherits a route, referral, session or mode parameter.
const names = {demo:'A9 Demo', testnet:'A9 Testnet', mainnet:'A9'};
const launches = [
  [320,568,2], [375,667,2], [375,812,3], [390,844,3], [393,852,3], [402,874,3],
  [414,896,2], [414,896,3], [428,926,3], [430,932,3], [440,956,3],
].map(([width,height,ratio]) => ({
  src: 'pwa/launch-' + width*ratio + 'x' + height*ratio + '.png',
  media: '(device-width: '+width+'px) and (device-height: '+height+'px) and (-webkit-device-pixel-ratio: '+ratio+') and (orientation: portrait)',
}));
const icons = [
  ['192',192,'any'], ['512',512,'any'], ['maskable',512,'maskable'],
].map(([file,size,purpose]) => ({src:'pwa/'+file+'.png',sizes:size+'x'+size,type:'image/png',purpose}));
export const installImages = [...icons, ...launches].map(item => item.src).concat('pwa/apple-touch-icon.png');
export function manifest(channel) {
  const name = names[channel];
  return JSON.stringify({
    id:'./a9-'+channel, name, short_name:name, start_url:'./', scope:'./',
    display:'standalone', background_color:'#03090c', theme_color:'#03090c', icons,
  })+'\n';
}
export function installHead(channel) {
  return `<link rel="manifest" href="./a9.webmanifest">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${names[channel]}">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<link rel="apple-touch-icon" sizes="180x180" href="./pwa/apple-touch-icon.png">
${launches.map(({src,media}) => `<link rel="apple-touch-startup-image" media="${media}" href="./${src}">`).join('\n')}`;
}

import {BLIND_CHEST_HISTORY} from '../../backend/src/paid-chest-rewards.mjs';
import {cutFor} from './js/realm-clips.js';

// Clips are static public assets, only requested from the export panel.
export const realmClips=Object.freeze([...new Set(BLIND_CHEST_HISTORY.flatMap(({skuId,blindRewards})=>
  blindRewards.map(reward=>cutFor({skuId,reward}))))].sort());

// Only the opening scene requests these files. Neither demo tests nor test fixtures ship.
export const boxFilmAssets = Object.freeze([
  ...realmClips,
  'box-film/player.js', 'box-film/audio.js', 'box-film/deal.js', 'box-film/table.js',
  'box-film/foley.js', 'box-film/deck-art.js', 'box-film/plate.js', 'box-film/scenes.js', 'box-film/crystal.js',
  'box-film/emerald.js', 'box-film/eclipse.js', 'box-film/spectrum.js',
  ...[0,1,2,3].map(i=>'box-film/fallback'+i+'.webp'),
]);

import { startGrepBardWiki } from './main.js';

startGrepBardWiki(Risuai).catch(error => {
    console.error('[grep-bardwiki] 시작 실패:', error);
});

import {eraseRecentHistory} from './topic-cache.js';

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('message', event => {
  const {
    data: stamp,
    ports: [reply]
  } = event;
  if (typeof stamp !== 'string' || !reply) return;
  event.waitUntil(
    eraseRecentHistory(stamp).then(() => reply.postMessage(null))
  );
});

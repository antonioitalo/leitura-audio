import { CatalogProvider } from './notebooklm-catalog.js';

const names = { catalog: 'Biblioteca' };
export const providerName = server => names[typeof server === 'string' ? server : server?.provider || 'catalog'] || 'Biblioteca';

export class ServerClient {
  constructor() {
    this.clients = {
      catalog: new CatalogProvider(),
    };
  }
  client(server) {
    return this.clients[server?.provider || 'catalog'] || this.clients.catalog;
  }
  connect(server) { return this.client(server).connect(server); }
  libraries(server) { return this.client(server).libraries(server); }
  books(server, ...args) { return this.client(server).books(server, ...args); }
  libraryProgress(server, ...args) { return this.client(server).libraryProgress(server, ...args); }
  bookProgress(server, ...args) { return this.client(server).bookProgress(server, ...args); }
  tracks(server, ...args) { return this.client(server).tracks(server, ...args); }
  transcript() { return Promise.resolve(null); }
  mediaURL(server, ...args) { return this.client(server).mediaURL(server, ...args); }
  downloadURL(server, ...args) { return this.client(server).downloadURL(server, ...args); }
  artworkURL(server, ...args) { return this.client(server).artworkURL(server, ...args); }
  timeline() { return Promise.resolve(); }
  markPlayed() { return Promise.resolve(); }
}

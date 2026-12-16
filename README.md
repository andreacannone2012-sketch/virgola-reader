# Virgola Reader

Lettore PDF self-hosted per PC e NAS, con priorità a nitidezza, zoom fluido, rendering progressivo e annotazioni affidabili.

> Stato: prima base funzionante in sviluppo. Non è ancora una versione stabile per uso quotidiano: serve validazione su PDF reali, PC e NAS.

## Principi

- **Offline-first:** lettura, importazione, annotazioni e salvataggio funzionano senza Internet. Nessuna CDN, telemetria o chiamata a servizi esterni durante l'uso.
- **Android indipendente:** l'app Virgola Android continua a funzionare anche senza NAS, rete o sincronizzazione. Questo progetto non è una sua dipendenza.
- **Nessuna sync in questa fase:** non esistono endpoint di sincronizzazione e il Reader non contatta l'app Android.
- **Nessuna perdita silenziosa:** annotazioni separate dal PDF originale; tombstone locali, registro eventi e revisioni. In futuro conflitti e cancellazioni dovranno essere gestiti in modo conservativo, con conferma esplicita per cancellazioni condivise.
- **Dati locali:** PDF e database persistono nel volume Docker.

## Avvio rapido

Richiede Docker Engine e Docker Compose v2. Il workflow GitHub Actions pubblica l'immagine su GHCR quando le modifiche arrivano su `main` (e quando viene creato un tag `v*`).

Per ZimaOS basta usare questo Compose e creare prima la cartella persistente `data`:

```bash
mkdir -p data
docker compose up -d
```

Aprire `http://IP-DEL-NAS:8787` dal PC. Per aggiornare l'immagine: `docker compose pull && docker compose up -d`.

Se il package GHCR resta privato, autenticare Docker sul NAS con un token GitHub che abbia permesso `read:packages` prima di avviare lo stack. In alternativa, rendere pubblico il package nelle impostazioni di GitHub Packages.

Per cambiare porta: `VIRGOLA_READER_PORT=8788 docker compose up -d`.

I PDF e SQLite vengono salvati in `./data`. Per un backup coerente, fermare prima il container: `docker compose down`, copiare `data`, poi riavviare.

Non esporre la porta direttamente su Internet. Usare solo LAN/VPN fidata; prima di accessi non fidati va aggiunta autenticazione.

## Architettura

- Frontend React + TypeScript + Vite.
- PDF.js 6.5.438 con worker e risorse locali (CMap, font standard, WASM, ICC).
- Backend FastAPI.
- Persistenza SQLite e PDF nel volume `/data`.
- Docker Compose con healthcheck e hardening di base.

### Rendering

Canvas ad alta densità, oversampling iniziale 1,25x, larghezza massima 4096 px, budget bitmap e cache LRU da 96 MiB. Durante lo zoom la bitmap presente viene scalata subito e la nuova rasterizzazione viene eseguita dopo il gesto.

### Funzioni presenti nella prima base

- Libreria PDF locale e importazione PDF.
- Navigazione pagine e layout singolo/doppio/automatico.
- Zoom e ricerca limitata alla pagina corrente.
- Strumenti Mano, Link, penna, evidenziatore, testo e gomma.
- Annotazioni su livello separato e coordinate normalizzate.
- Stato di lettura e annotazioni persistiti localmente.

Non è ancora parità funzionale con il lettore Android. La qualità va confrontata con PDF reali e con il tablet; restano da completare UX, strumenti avanzati, recupero/backup e test prestazionali approfonditi.

## Modello dati e futura sincronizzazione

Ogni annotazione ha UUID stabile, libro/pagina, tipo e payload, date, dispositivo d'origine, revisione e tombstone. Ogni modifica genera un evento append-only. Le cancellazioni attuali sono locali al Reader e non vengono propagate.

**Non implementare last-write-wins.** Una futura sincronizzazione dovrà conservare modifiche concorrenti e conflitti, e richiedere conferma esplicita prima di propagare cancellazioni a tutti i dispositivi. La sincronizzazione non dovrà mai essere necessaria per usare Virgola Android offline.

## API locale

- `GET /api/health`, `GET /api/meta`, `GET /api/books`
- `POST /api/books` per importare PDF
- `GET /api/books/{id}/file`
- `GET/PUT /api/books/{id}/reading-state`
- `GET/PUT/DELETE /api/books/{id}/annotations/{annotation_id}`

Non esistono API di sync né cancellazioni remote.

## Prossimi passi

1. Test su PDF vettoriali, scansioni, font incorporati, rotazioni e documenti lunghi.
2. Correggere eventuali problemi di rendering e annotazioni ad alto zoom.
3. Verificare memoria e prestazioni su PC e NAS.
4. Rifinire strumenti, selezione, annulla/ripristina e interfaccia.
5. Aggiungere esportazione/importazione backup.
6. Solo in seguito progettare un protocollo sync sicuro e opzionale.

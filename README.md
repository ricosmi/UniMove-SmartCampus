# UniMove – Hartă de mobilitate pentru studenți (Târgu Mureș / UMFST)

Hartă 3D interactivă + asistent AI: „Cum ajung de la cămin la facultate până la 8?”
Compară **autobuz, bicicletă/trotinetă, pe jos, mașină + parcare** și îți spune **la ce oră să pleci**.
Limbi: **RO / HU / EN** · Temă **dark / light** · Funcționează pe desktop și mobil.

## Pornire (HU: Indítás)

```bash
cd ~/Desktop/UniMove-TarguMures
npm install        # o singură dată
npm start          # apoi deschide http://localhost:5173
```

Necesită Node.js 18+ și internet (hartă, rutare și vreme live).

### Asistent AI cu Claude (opțional)
Fără cheie, asistentul folosește un **motor local** (înțelege RO/HU/EN: locuri, oră, ploaie, parcări, piste).
Ca să folosești **Claude** (agent cu unelte: `search_places`, `plan_trip`, `find_nearby`, `get_weather`):

```bash
ANTHROPIC_API_KEY=sk-ant-... npm start
```

Dacă API-ul nu răspunde, aplicația revine automat la motorul local.

## Publicare pe alwaysdata (HTTPS → GPS merge și pe telefon)

1. Urcă fișierele din `unimove-deploy.zip` (sau folderul fără `node_modules`) în `~/unimove/` prin SFTP/SSH (`ssh-<cont>.alwaysdata.net`).
2. Prin SSH: `cd ~/unimove && npm install --omit=dev`
3. Admin alwaysdata → **Web → Sites → Add a site**:
   - Addresses: ex. `unimove.domeniultau.ro` (sau `<cont>.alwaysdata.net/unimove`)
   - Type: **Node.js** · Command: `node server.js` · Working directory: `unimove`
   - (opțional) Environment: `ANTHROPIC_API_KEY=...` pentru Claude
4. **SSL**: activează certificatul Let's Encrypt și „Force HTTPS” (necesar pentru GPS pe telefon).

Serverul citește singur `ALWAYSDATA_HTTPD_IP` / `ALWAYSDATA_HTTPD_PORT` (sau `IP` / `PORT`).

Variantă fără Node.js: urcă doar conținutul folderului `public/` într-un subfolder al site-ului existent.
Totul merge în browser (hartă, rute, GPS, asistent local) – lipsește doar asistentul Claude.

## Ce face
- **Planificator**: de unde → unde, ora de sosire (08/10/12 sau „cât mai repede”), vreme live / vreme bună / plouă, „bus întârziat”.
- **4 variante** cu ora exactă de plecare, durată, linii de autobuz, stații, % pe pistă de biciclete, CO₂, parcare.
- **Hartă 3D** (MapLibre + OpenFreeMap): clădiri 3D, linii de autobuz, stații, piste de biciclete, parcări (meniul „Straturi”), comutare 2D/3D.
- **Asistent AI** în limbaj natural, cu sugestii rapide; traseul apare automat pe hartă.
- **Ghid rapid** (anul I & Erasmus): toate campusurile UMFST, căminele, spitalele.
- **Date Primărie & Univ.**: acoperirea cu transport public pentru fiecare cămin/campus, cele mai căutate trasee și modurile alese.
- Link-uri partajabile: `#from=camin1&to=umfst-main&t=08:00&lang=hu`.

## Date
| Ce | Sursă |
|---|---|
| 22 linii autobuz, 119 stații (trasee) | OpenStreetMap (Overpass), `tools/raw/` |
| 34 km piste biciclete, 343 parcări publice | OpenStreetMap |
| Cămine, facultăți, spitale (coordonate) | OpenStreetMap / Nominatim (`public/data/places.json`) |
| Rutare pe jos / bicicletă / mașină | OSRM – routing.openstreetmap.de |
| Vreme live | Open-Meteo |

**Important (de spus juriului):** Transport Local SA nu publică orar GTFS, deci **orele autobuzelor sunt estimate**
(frecvență ~12 min la oră de vârf, ~20 min în rest). Traseele din OSM pot fi parțial neactualizate.
Arhitectura acceptă un GTFS real când Primăria îl publică.

Regenerare date: `npm run data` (scriptul `tools/build_data.py` citește exporturile din `tools/raw/`).

## Structură
```
server.js              server local + agent Claude (/api/chat) + fallback local
public/index.html      interfața
public/css/styles.css  design (dark/light, responsive)
public/js/app.js       hartă, planificator, chat, ghid, dashboard
public/js/engine.js    logica de rutare, căutare, NLU local (folosit și de server)
public/js/i18n.js      texte RO / HU / EN
public/data/*.json     date OSM procesate
tools/                 scriptul de date + exporturile brute OSM
```

Hartă © OpenStreetMap contributors (ODbL) · OpenFreeMap · OpenMapTiles · OSRM · Open-Meteo · icoane Lucide.

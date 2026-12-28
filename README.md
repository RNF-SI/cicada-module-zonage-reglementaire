# Module Docker CICADA : Zonage réglementaire (Standard ZPF)

Module externe autonome pour la bancarisation des zonages réglementaires (standard ZPF / LIFE Biodiv'France) dans CICADA.

## Structure du projet

L'organisation suit la même séparation que le dépôt principal **CICADA** (`backend/` + `frontend/`), tout en conservant le `Dockerfile` unique à la racine exigé par le contrat des modules Docker CICADA :

```text
cicada-module-zonages-reglementaires/
├── Dockerfile                        # Image Docker du module (contrat OCI CICADA)
├── README.md
├── backend/
│   ├── manage.py                     # Point d'entrée CLI (runserver, init_db, reset_demo)
│   ├── requirements.txt              # Dépendances Python
│   ├── config/
│   │   └── settings.py               # Configuration centralisée (env, PostgreSQL, chemins)
│   ├── apps/
│   │   ├── core/                     # Socle transverse (lecture publique, rôles d'édition, pont CICADA RO, PG, HTTP)
│   │   │   ├── access.py             # Contrôle d'édition par rôle réglementaire (circuit ValidationRequest CICADA)
│   │   │   ├── bridge.py
│   │   │   ├── db.py
│   │   │   ├── http_utils.py
│   │   │   └── sql/schema.sql        # DDL PostgreSQL/PostGIS (5 tables MCD ZPF)
│   │   ├── referentiel/              # Référentiel ZPF & nomenclatures
│   │   │   ├── data/activites_zpf.csv
│   │   │   ├── loader.py
│   │   │   └── nomenclatures.py
│   │   └── zonages/                  # Domaine métier (CRUD, géométries, exports, seed)
│   │       ├── geo_utils.py
│   │       ├── repository.py
│   │       ├── seed.py
│   │       ├── services_export.py
│   │       └── views.py
│   └── tests/
│       └── test_module.py
└── frontend/                         # Application Angular 22 (TypeScript + HTML + CSS)
    ├── angular.json
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── index.html
        ├── main.ts
        ├── styles.css
        ├── app/
        │   ├── app.component.{ts,html}   # Shell Hero, navigation, exports & contexte CICADA
        │   ├── app.config.ts
        │   ├── core/                     # models/, services/ (api, ui, zonages-store)
        │   ├── shared/                   # components/ (confirm-dialog, toast, tag-badge), map-layers.ts
        │   └── features/                 # home/, explorer/, textes/, zones/, dispositions/, access/
        └── assets/
            └── vendor/                   # leaflet/, leaflet-draw/ embarqués
```

## Architecture PostgreSQL / PostGIS cloisonnée & lecture seule CICADA

- Ce module s'exécute dans son **propre conteneur Docker isolé** (réseau interne dédié, `ReadonlyRootfs`, `CapDrop ALL`, `no-new-privileges`, utilisateur non-root `moduleuser` UID `10001`) et déclare `LABEL org.cicada.module.database="postgres"` ainsi que `LABEL org.cicada.module.storage="volume"` (volume nommé dédié sur `/module/data` pour les pièces jointes).
- Au démarrage du conteneur, CICADA provisionne automatiquement dans sa base PostgreSQL / PostGIS :
  - un **rôle dédié** `cicada_mod_zonages_reglementaires` (sans droit `SUPERUSER`, `CREATEDB` ni `CREATEROLE`, avec `CONNECTION LIMIT 10` et timeouts stricts ; verrouillé `NOLOGIN` à la désinstallation) ;
  - un **schéma dédié** `mod_zonages_reglementaires` détenu par ce rôle, qui stocke les 5 tables du MCD (`t_texte`, `t_zone` avec colonne PostGIS `geometry(Geometry, 4326)` + index GIST, `cor_texte_zone`, `t_disposition` avec `attributs JSONB`, `cor_disposition_zone`) ;
  - un accès **strictement `SELECT` (lecture seule)** limité aux référentiels publics et tables autorisées du noyau CICADA (`ref_geo`, `ref_nomenclatures`, `taxonomie`, `ref_habitats`, `ref_inpg`, `ref_campanule`, `referentiels.t_espace_protege`, `referentiels.cor_ep_og`, `utilisateurs.bib_organismes`) — **aucun droit d'écriture sur le noyau CICADA, aucun accès à `general`, `utilisateurs.t_roles`, `referentiels.cor_redacteur_site`, `fichiers` ni aux secrets**.
- **Durcissement HTTP & iframe CICADA** :
  - Toute requête vers le module (hors `GET /health`) exige le secret partagé `X-Cicada-Internal-Secret` injecté par le proxy CICADA (variable `CICADA_INTERNAL_SECRET`, comparaison en temps constant).
  - L'origine parente certifiée `X-Cicada-Host-Origin` est injectée côté serveur dans `<meta name="cicada-host-origin">` et exposée par `GET /api/context` : le frontend cible et vérifie strictement `event.origin` et `event.source === window.parent` pour tous les échanges `postMessage` cross-origin (et rafraîchit ses données sur `cicada:host:session-refreshed`).
  - Les fonds de carte Leaflet utilisent uniquement des sources autorisées par la CSP stricte du proxy CICADA : **OpenStreetMap** (`https://*.tile.openstreetmap.org`, fond par défaut), **Plan IGN v2** et **Photo aérienne IGN** (`https://data.geopf.fr`) ainsi que **CARTO Voyager** (`https://*.basemaps.cartocdn.com`).
- En complément, le pont HTTP interne lecture seule (`/api/modules/bridge/sites/`, `plans/`, `organismes/`) filtre les données CICADA selon les droits réels de l'utilisateur connecté pour :
  - proposer la liste des **espaces protégés CICADA** (`ID_SITE`) à l'Étape 1 ;
  - afficher leurs **périmètres en fond de référence** sur la carte Leaflet à l'Étape 2 ;
  - copier en un clic le périmètre d'un site CICADA dans `mod_zonages_reglementaires.t_zone` (sans modifier le site CICADA).
- **Persistance** : les données étant stockées dans PostgreSQL (`mod_zonages_reglementaires`), elles persistent lors de la mise à jour ou du redémarrage du conteneur.
- **Lecture publique & écriture contrôlée par rôles réglementaires (cohérent avec *Mes sites*, sans modification du noyau CICADA)** :
  - `LABEL org.cicada.module.requires_access="true"` par défaut : la gestion des accès CICADA est activée dès l'installation du module afin que les demandes de rôles réglementaires (`POST /api/validations/request_module_access/`) fonctionnent immédiatement sans erreur ; la consultation et l'export des données restent ouverts dans le module.
  - La création, la modification et la suppression suivent les rôles CICADA et les rôles propres au module :
    - **Super administrateur** (`super_admin`) : édition globale.
    - **Référent OG** (`admin_og` CICADA) : édition sur tous les sites de son organisme (`referentiels.cor_ep_og`).
    - **Référent site CICADA** (*Mes sites*, si exposé par `/api/modules/bridge/sites/`) : édition sur le(s) site(s) dont il est référent.
    - **Référent OG réglementaire** (`role_og:<id_organisme>` certifié via `/_cicada/resources/role_og:<id>` et validé par `ValidationRequest` CICADA) : édition sur tous les sites de cet organisme **uniquement dans ce module**.
    - **Référent site réglementaire** (`role_site:<id_site>` certifié via `/_cicada/resources/role_site:<id>` et validé par `ValidationRequest` CICADA) : édition sur ce site **uniquement dans ce module**.
    - **Autres utilisateurs** : lecture seule.
  - Les demandes de rôles réglementaires passent par la modale native CICADA (`postMessage`), remontent dans **Mes demandes** et **Administration › Validations**, et sont lues en direct via `/api/modules/bridge/access/` (aucune table d'accès locale dupliquée dans le module).

## 1. Construire l'image Docker en local

Depuis ce dossier (`cicada-module-zonages-reglementaires`) :

```bash
docker build -t cicada-module-zonages-reglementaires:latest .
```

## 2. Installer et tester le module dans CICADA

1. Démarrez la stack locale CICADA (`docker compose up -d`).
2. Connectez-vous en super administrateur (`admin@test.fr` / `Test123!`).
3. Ouvrez **Administration › Accès modules** (`/administration/modules`).
4. Dans le panneau **Modules externes Docker**, cliquez sur l'image détectée `cicada-module-zonages-reglementaires:latest` (ou saisissez son nom puis cliquez sur **Inspecter l'image**).
5. Cliquez sur **Installer et démarrer**.
6. La tuile **Zonages réglementaires** apparaît sur `/accueil` et ouvre `/modules/zonages_reglementaires`.

## 3. Développement & tests

### Frontend Angular

```bash
cd frontend
npm install
npm run typecheck   # Vérification TypeScript
npm run build       # Compile le bundle de production dans frontend/dist/browser/
npm start           # Serveur de dev Angular (proxy /api vers http://127.0.0.1:8080)
```

### Tests unitaires backend

```bash
python3 -m unittest discover -s backend/tests -v
```

## 4. Fonctionnalités incluses

- **Étape 1 — Textes (`1_Texte`)** : formulaire complet (21 champs), gestion Permanent / Temporaire (`DATE_FIN`), lien vers texte modifié (`ID_TEXTE_MODIFIE`), pièce jointe (`DOCUMENT`), validation.
- **Étape 2 — Zones (`2_Zone` & `3_Cor_Zone_Texte`)** : carte Leaflet + Leaflet.draw embarquée en local (dessin polygone/rectangle/ligne/point + import GeoJSON), validation WGS84 (EPSG:4326), relation n-n avec les textes.
- **Étapes 3 & 4 — Dispositions & Exceptions (`4_Dispositions` & `5_Cor_Zone_Disposition`)** :
  - Saisie article par article avec verbatim justificatif.
  - Sélection multiple sur la portée (Activités ZPF 4 niveaux ou Thèmes) pour créer automatiquement une disposition par code sélectionné.
  - Gestion hiérarchique des exceptions (`ID_DISPOSITION_PARENTE`), avec **suggestions automatiques de la matrice Thème ↔ ZPF** et **réplication d'une même exception sur plusieurs règles mères sélectionnées**.
  - Qualificatifs : attributs transversaux et pratiques associées filtrées selon la branche ZPF.
- **Référentiel ZPF & Nomenclatures** : explorateur complet des activités humaines ZPF (sections A à T, niveaux 0 à 3), attributs, pratiques, nomenclatures et matrice de correspondance.
- **Exports** : Standard complet JSON (5 tables), CSV des dispositions (Excel), GeoJSON des zones enrichies (QGIS).

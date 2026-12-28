SET search_path TO "{{SCHEMA}}", public;

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".t_texte (
    id_texte SERIAL PRIMARY KEY,
    id_site INTEGER,
    type_reglementation TEXT NOT NULL DEFAULT '',
    nom_reglementation TEXT NOT NULL,
    type_texte TEXT NOT NULL DEFAULT '',
    titre_texte TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    document TEXT NOT NULL DEFAULT '',
    autorite TEXT NOT NULL DEFAULT '',
    statut_texte TEXT NOT NULL DEFAULT 'En vigueur',
    permanent_temporaire BOOLEAN NOT NULL DEFAULT TRUE,
    date_signature TEXT NOT NULL DEFAULT '',
    date_publication TEXT NOT NULL DEFAULT '',
    date_entree_vigueur TEXT NOT NULL DEFAULT '',
    date_fin TEXT NOT NULL DEFAULT '',
    periode TEXT NOT NULL DEFAULT '',
    id_texte_modifie INTEGER REFERENCES "{{SCHEMA}}".t_texte(id_texte) ON DELETE SET NULL,
    auteur_saisie TEXT NOT NULL DEFAULT '',
    date_validation TEXT NOT NULL DEFAULT '',
    validateur TEXT NOT NULL DEFAULT '',
    couvre_site_entier BOOLEAN NOT NULL DEFAULT FALSE,
    created_by_id INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE "{{SCHEMA}}".t_texte ADD COLUMN IF NOT EXISTS created_by_id INTEGER;
ALTER TABLE "{{SCHEMA}}".t_texte ADD COLUMN IF NOT EXISTS couvre_site_entier BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".cor_texte_site (
    id_texte INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_texte(id_texte) ON DELETE CASCADE,
    id_site INTEGER NOT NULL,
    PRIMARY KEY (id_texte, id_site)
);

CREATE INDEX IF NOT EXISTS idx_mod_texte_site_site ON "{{SCHEMA}}".cor_texte_site(id_site);

INSERT INTO "{{SCHEMA}}".cor_texte_site (id_texte, id_site)
SELECT id_texte, id_site
FROM "{{SCHEMA}}".t_texte
WHERE id_site IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".t_zone (
    id_zone SERIAL PRIMARY KEY,
    nom_zone TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    geom geometry(Geometry, 4326),
    source_site_id INTEGER,
    created_by_id INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE "{{SCHEMA}}".t_zone ADD COLUMN IF NOT EXISTS created_by_id INTEGER;
ALTER TABLE "{{SCHEMA}}".t_zone ADD COLUMN IF NOT EXISTS source_site_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_mod_zone_geom ON "{{SCHEMA}}".t_zone USING GIST (geom);

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".cor_texte_zone (
    id_texte INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_texte(id_texte) ON DELETE CASCADE,
    id_zone INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_zone(id_zone) ON DELETE CASCADE,
    PRIMARY KEY (id_texte, id_zone)
);

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".t_disposition (
    id_disposition SERIAL PRIMARY KEY,
    id_texte INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_texte(id_texte) ON DELETE CASCADE,
    type_portee TEXT NOT NULL DEFAULT '',
    code_portee TEXT NOT NULL DEFAULT '',
    portees JSONB NOT NULL DEFAULT '[]'::jsonb,
    regime TEXT NOT NULL,
    attributs JSONB NOT NULL DEFAULT '[]'::jsonb,
    condition_temporelle TEXT NOT NULL DEFAULT '',
    condition_quantitative TEXT NOT NULL DEFAULT '',
    condition_autre TEXT NOT NULL DEFAULT '',
    article TEXT NOT NULL DEFAULT '',
    alinea TEXT NOT NULL DEFAULT '',
    verbatim TEXT NOT NULL DEFAULT '',
    id_disposition_parente INTEGER REFERENCES "{{SCHEMA}}".t_disposition(id_disposition) ON DELETE CASCADE,
    portees_parentes JSONB NOT NULL DEFAULT '[]'::jsonb,
    id_groupe_exception TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE "{{SCHEMA}}".t_disposition ADD COLUMN IF NOT EXISTS portees JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "{{SCHEMA}}".t_disposition ADD COLUMN IF NOT EXISTS alinea TEXT NOT NULL DEFAULT '';
ALTER TABLE "{{SCHEMA}}".t_disposition ADD COLUMN IF NOT EXISTS id_groupe_exception TEXT;
ALTER TABLE "{{SCHEMA}}".t_disposition ADD COLUMN IF NOT EXISTS portees_parentes JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_mod_disp_texte ON "{{SCHEMA}}".t_disposition(id_texte);
CREATE INDEX IF NOT EXISTS idx_mod_disp_parent ON "{{SCHEMA}}".t_disposition(id_disposition_parente);
CREATE INDEX IF NOT EXISTS idx_mod_disp_groupe_exc ON "{{SCHEMA}}".t_disposition(id_groupe_exception);

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".f_unaccent_text(val TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT translate(
        replace(
            replace(lower(COALESCE(val, '')), 'œ', 'oe'),
            'æ',
            'ae'
        ),
        'àâäáãåçéèêëíìîïñóòôöõúùûüýÿ',
        'aaaaaaceeeeiiiinooooouuuuyy'
    );
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".f_disposition_search_vector(
    p_code_portee TEXT,
    p_portees JSONB,
    p_attributs JSONB,
    p_verbatim TEXT,
    p_article TEXT,
    p_alinea TEXT,
    p_condition_temporelle TEXT,
    p_condition_quantitative TEXT,
    p_condition_autre TEXT
)
RETURNS tsvector
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT to_tsvector(
        'pg_catalog.french'::regconfig,
        "{{SCHEMA}}".f_unaccent_text(
            COALESCE(p_code_portee, '')
            || ' ' || COALESCE(p_portees::text, '')
            || ' ' || COALESCE(p_attributs::text, '')
            || ' ' || COALESCE(p_verbatim, '')
            || ' ' || COALESCE(p_article, '')
            || ' ' || COALESCE(p_alinea, '')
            || ' ' || COALESCE(p_condition_temporelle, '')
            || ' ' || COALESCE(p_condition_quantitative, '')
            || ' ' || COALESCE(p_condition_autre, '')
        )
    );
$$;

CREATE INDEX IF NOT EXISTS idx_mod_disp_search_fts
ON "{{SCHEMA}}".t_disposition
USING GIN (
    "{{SCHEMA}}".f_disposition_search_vector(
        code_portee,
        portees,
        attributs,
        verbatim,
        article,
        alinea,
        condition_temporelle,
        condition_quantitative,
        condition_autre
    )
);

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".cor_disposition_zone (
    id_disposition INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_disposition(id_disposition) ON DELETE CASCADE,
    id_zone INTEGER NOT NULL REFERENCES "{{SCHEMA}}".t_zone(id_zone) ON DELETE CASCADE,
    PRIMARY KEY (id_disposition, id_zone)
);

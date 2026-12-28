/**
 * Moteur d'indexation et de recherche plein texte français en mémoire
 * pour l'exploration cartographique, la saisie de dispositions et les listes.
 *
 * Prend en charge :
 * - Normalisation Unicode (accents, ligatures œ/æ, apostrophes, élisions d'/l'...)
 * - Racinisation française (pluriels irréguliers animal/animaux, végétal/végétaux,
 *   travail/travaux, eau/eaux, feu/feux, flexions masculin/féminin et familles verbales)
 * - Mots composés avec ou sans trait d'union (éco-pâturage / ecopaturage, 4 x 4 / 4x4)
 * - Codes hiérarchiques ZPF et références d'articles (L.1.11.4, l1.11, ANI.8...)
 * - Dictionnaire d'équivalences et d'expansions métier ZPF (cheval -> Équins, vache -> Bovin...)
 * - Tolérance orthographique (doubles consonnes, variantes phonétiques et fautes de frappe)
 * - Pondération par champ (titre/code > exemples/catégorie > définition/verbatim)
 */

export interface WeightedSearchField {
  text: string | null | undefined;
  weight?: number;
}

export interface SearchHit<T> {
  item: T;
  score: number;
  index: number;
}

export interface ParsedQueryToken {
  raw: string;
  compact: string;
  isCodeLike: boolean;
  stem: string;
  folded: string;
  synonymStems: ReadonlySet<string>;
}

export interface ParsedSearchQuery {
  normalized: string;
  tokens: ParsedQueryToken[];
}

interface IndexedField {
  normalized: string;
  weight: number;
  tokens: Set<string>;
  tokenList: string[];
  stems: Set<string>;
  foldedStems: Set<string>;
}

interface IndexedDocument<T> {
  item: T;
  index: number;
  primaryNormalized: string;
  fields: IndexedField[];
}

const FRENCH_STOPWORDS = new Set<string>([
  'a',
  'au',
  'aux',
  'ce',
  'ces',
  'cet',
  'cette',
  'comme',
  'dans',
  'de',
  'des',
  'dont',
  'du',
  'en',
  'est',
  'et',
  'etre',
  'la',
  'le',
  'les',
  'leur',
  'leurs',
  'meme',
  'memes',
  'ne',
  'ni',
  'ou',
  'par',
  'pas',
  'plus',
  'pour',
  'que',
  'qui',
  'sa',
  'ses',
  'soit',
  'son',
  'sont',
  'sur',
  'tous',
  'tout',
  'toute',
  'toutes',
  'un',
  'une',
]);

const IRREGULAR_STEMS: Record<string, string> = {
  // Pluriels en -aux -> -ail
  travaux: 'travail',
  coraux: 'corail',
  baux: 'bail',
  vitraux: 'vitrail',
  emaux: 'email',
  soupiraux: 'soupirail',
  vantaux: 'vantail',
  // Pluriels et formes irrégulières
  animaux: 'animal',
  chevaux: 'cheval',
  eaux: 'eau',
  feux: 'feu',
  lieux: 'lieu',
  pieux: 'pieu',
  jeux: 'jeu',
  voeux: 'voeu',
  yeux: 'oeil',
  cieux: 'ciel',
  aieux: 'aieul',
  oeufs: 'oeuf',
  boeufs: 'boeuf',
  // Pluriels en -oux
  cailloux: 'caillou',
  hiboux: 'hibou',
  genoux: 'genou',
  bijoux: 'bijou',
  choux: 'chou',
  joujoux: 'joujou',
  poux: 'pou',
};

const DERIVATIONAL_SUFFIXES: ReadonlyArray<
  readonly [suffix: string, minStem: number, replacement?: string]
> = [
  ['issement', 4],
  ['issante', 4],
  ['issant', 4],
  ['atoire', 4],
  ['atrice', 4],
  ['ateur', 4],
  ['ation', 4],
  ['ition', 4],
  ['ution', 4],
  ['ement', 4],
  ['ette', 6],
  ['iste', 4],
  ['isme', 4],
  ['ique', 5],
  ['euse', 4],
  ['eux', 4],
  ['ante', 4],
  ['ant', 4],
  ['age', 4],
  ['eur', 4],
  ['ive', 4],
  ['if', 4],
  ['iere', 3, 'ier'],
  ['ale', 5],
  ['al', 5],
  ['erie', 4],
  ['ade', 4],
  ['ing', 4],
  ['ee', 4],
  ['ir', 4],
];

// Groupes d'équivalence symétriques adaptés au référentiel ZPF et aux textes réglementaires
const SYMMETRIC_SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['animal', 'faune', 'faunistique'],
  ['vegetal', 'flore', 'floristique', 'plante', 'botanique'],
  ['equin', 'equide', 'equestre', 'cheval', 'poney', 'ane', 'cavalier', 'equitation'],
  ['bovin', 'vache', 'boeuf', 'veau', 'taureau', 'genisse'],
  ['ovin', 'mouton', 'brebis', 'agneau', 'belier'],
  ['caprin', 'chevre', 'bouc', 'chevreau'],
  ['porcin', 'porc', 'cochon', 'truie'],
  ['volaille', 'poule', 'poulet', 'avicole'],
  ['cervide', 'cerf', 'biche', 'chevreuil', 'daim'],
  ['chien', 'canin', 'canide'],
  ['cheptel', 'betail', 'troupeau'],
  ['velo', 'bicyclette', 'cycle', 'cyclisme', 'vtt', 'vae', 'cyclotourisme'],
  ['embarcation', 'bateau', 'navire', 'barque', 'canot'],
  ['bivouac', 'camping', 'campement', 'tente'],
  ['campingcar', 'caravane', 'fourgon', 'van'],
  ['cueillette', 'collecte', 'ramassage', 'recolte', 'prelevement'],
  ['bruit', 'sonore', 'sonorisation', 'acoustique'],
  ['lumiere', 'lumineux', 'eclairage'],
  ['dechet', 'ordure', 'poubelle', 'detritus', 'pollution'],
  ['feu', 'flamme', 'brulis', 'brulage', 'ecobuage', 'incendie', 'barbecue', 'rechaud'],
  ['randonnee', 'rando', 'balade', 'promenade', 'marche', 'pedestre'],
  ['baignade', 'natation', 'nage', 'nager'],
  ['chasse', 'cynegetique'],
  ['peche', 'halieutique'],
  ['sylvicole', 'sylviculture', 'foret', 'forestier'],
  ['agricole', 'agriculture'],
  ['photographie', 'photo', 'tournage', 'video', 'film', 'audiovisuel'],
  ['arme', 'fusil', 'carabine', 'munition'],
  ['mineral', 'roche', 'pierre', 'caillou', 'galet', 'cristal'],
  ['jetski', 'vnm'],
  ['chauvesouris', 'chiroptere'],
];

// Expansions directionnelles (terme spécifique tapé -> concept plus général du référentiel ZPF)
const DIRECTED_CONCEPT_EXPANSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  voiture: ['automobile', 'vehicule', 'routier'],
  auto: ['automobile', 'vehicule', 'routier'],
  automobile: ['vehicule', 'routier'],
  camion: ['vehicule', 'marchandise', 'routier'],
  moto: ['motocycle', 'vehicule', 'motorise'],
  motocross: ['motocycle', 'vehicule', 'motorise'],
  quad: ['vehicule', 'motorise'],
  '4x4': ['vehicule', 'motorise'],
  buggy: ['vehicule', 'motorise'],
  scooter: ['cyclomoteur', 'vehicule'],
  mobylette: ['cyclomoteur', 'vehicule'],
  motoneige: ['neige', 'engin', 'motorise'],
  avion: ['aeronef', 'survol', 'aerien', 'aviation'],
  helicoptere: ['aeronef', 'survol', 'aerien', 'heliportage'],
  helico: ['helicoptere', 'aeronef', 'survol', 'aerien', 'heliportage'],
  ulm: ['aeronef', 'survol', 'aerien'],
  drone: ['survol', 'telepilotage', 'aerien'],
  parapente: ['survol', 'vol', 'aerien'],
  planeur: ['survol', 'vol', 'aerien'],
  deltaplane: ['survol', 'vol', 'aerien'],
  montgolfiere: ['ballon', 'aerostat', 'survol', 'vol'],
  kayak: ['pagaie', 'embarcation', 'navigation', 'nautique'],
  canoe: ['pagaie', 'embarcation', 'navigation', 'nautique'],
  paddle: ['pagaie', 'embarcation', 'navigation', 'nautique'],
  aviron: ['rame', 'embarcation', 'navigation', 'nautique'],
  voilier: ['voile', 'plaisance', 'embarcation', 'navigation'],
  pedalo: ['pedale', 'embarcation', 'navigation'],
  parking: ['stationnement'],
  pieton: ['personne', 'pedestre', 'randonnee'],
  aveugle: ['voyant', 'chien'],
  malvoyant: ['voyant', 'chien'],
  champignon: ['fonge', 'cueillette', 'collecte'],
  fleur: ['plante', 'vegetal', 'cueillette'],
  arbre: ['bois', 'forestier', 'vegetal'],
  oiseau: ['faune', 'animal', 'ornithologique'],
  poisson: ['peche', 'pisciculture', 'aquatique', 'alevinage'],
  insecte: ['faune', 'animal', 'entomologique'],
};

const RE_CODE_TOKEN = /#?[a-z0-9]+(?:[.-][a-z0-9]+)+/g;
const RE_HYPHEN_COMPOUND = /[a-z]{2,}(?:-[a-z0-9]{2,})+/g;
const RE_ELISION = /(^|[^a-z0-9])(?:d|l|qu|n|s|c|m|t|j)'(?=[a-z])/g;
const RE_WORD_TOKEN = /[a-z0-9]+/g;

/**
 * Normalise une chaîne pour la recherche (minuscules, sans accents ni ligatures).
 */
export function normalizeSearchText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .replace(/ß/g, 'ss')
    .replace(/[’‘ʼ`´]/g, "'")
    .replace(/[–—−]/g, '-')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b4\s*x\s*4\b/g, '4x4')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Racinisation française légère et déterministe (pluriels irréguliers, genre et dérivations).
 */
export function stemFrench(rawWord: string): string {
  let word = rawWord;
  if (word.length <= 2 || /\d/.test(word)) return word;

  const irregular = IRREGULAR_STEMS[word];
  if (irregular) return irregular;

  // Normalisation du pluriel
  if (word.endsWith('eaux') && word.length >= 5) {
    word = word.slice(0, -1);
  } else if (word.endsWith('aux') && word.length >= 5) {
    word = `${word.slice(0, -3)}al`;
  } else if (word.endsWith('s') && word.length >= 4 && !word.endsWith('us')) {
    word = word.slice(0, -1);
  }

  const irregularAfterPlural = IRREGULAR_STEMS[word];
  if (irregularAfterPlural) return irregularAfterPlural;

  // Suffixes dérivationnels et flexionnels (un seul passage, du plus spécifique au plus court)
  let stripped = false;
  for (const [suffix, minStem, replacement] of DERIVATIONAL_SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= minStem) {
      word = `${word.slice(0, -suffix.length)}${replacement ?? ''}`;
      stripped = true;
      break;
    }
  }

  // Infinitifs du 1er groupe en -er (en préservant les noms en -ier et danger/hiver)
  if (
    !stripped &&
    word.endsWith('er') &&
    !word.endsWith('ier') &&
    word !== 'danger' &&
    word !== 'hiver' &&
    word.length - 2 >= 4
  ) {
    word = word.slice(0, -2);
  }

  // E muet final résiduel
  if (word.endsWith('e') && word.length >= 4) {
    word = word.slice(0, -1);
  }

  // Alternances orthographiques devant e/i (naviguer/navigation, pratiquer/pratique)
  if (word.length >= 5 && word.endsWith('gu')) {
    word = word.slice(0, -1);
  } else if (word.length >= 5 && word.endsWith('qu')) {
    word = `${word.slice(0, -2)}c`;
  }

  // Dédoublonnage de la consonne finale (naturelle -> naturel, aérienne -> aérien, randonnée -> randon)
  if (word.length >= 4) {
    word = word.replace(/([lntsrpmf])\1$/, '$1');
  }

  return word;
}

/**
 * Clé orthographique repliée pour absorber les oublis de doubles consonnes
 * et variantes phonétiques proches (randonee/randonnée, bivouaque/bivouac, kayack/kayak).
 */
export function foldOrthography(word: string): string {
  if (word.length < 5 || /\d/.test(word)) return '';
  return word
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'k')
    .replace(/ck/g, 'k')
    .replace(/c(?=[aou]|$)/g, 'k')
    .replace(/y/g, 'i')
    .replace(/([bcdfghjklmnpqrstvwxz])\1+/g, '$1');
}

// Construction unique de la table d'expansion de synonymes indexée par racine (stem)
const SYNONYM_STEMS_MAP: Map<string, Set<string>> = (() => {
  const map = new Map<string, Set<string>>();
  const link = (fromStem: string, toStem: string): void => {
    if (!fromStem || !toStem || fromStem === toStem) return;
    let bucket = map.get(fromStem);
    if (!bucket) {
      bucket = new Set<string>();
      map.set(fromStem, bucket);
    }
    bucket.add(toStem);
  };

  for (const group of SYMMETRIC_SYNONYM_GROUPS) {
    const stems = group.map((w) => stemFrench(normalizeSearchText(w)));
    for (const s1 of stems) {
      for (const s2 of stems) {
        link(s1, s2);
      }
    }
  }

  for (const [source, targets] of Object.entries(DIRECTED_CONCEPT_EXPANSIONS)) {
    const srcNorm = normalizeSearchText(source);
    const srcStem = stemFrench(srcNorm);
    for (const target of targets) {
      const tgtStem = stemFrench(normalizeSearchText(target));
      link(srcStem, tgtStem);
      link(srcNorm, tgtStem);
    }
  }

  return map;
})();

const EMPTY_STEM_SET: ReadonlySet<string> = new Set<string>();

function expandQueryStems(rawToken: string, stem: string): ReadonlySet<string> {
  const byStem = SYNONYM_STEMS_MAP.get(stem);
  const byRaw = rawToken !== stem ? SYNONYM_STEMS_MAP.get(rawToken) : undefined;
  if (!byStem && !byRaw) return EMPTY_STEM_SET;
  if (byStem && !byRaw) return byStem;
  if (!byStem && byRaw) return byRaw;
  const merged = new Set<string>(byStem);
  for (const s of byRaw!) merged.add(s);
  return merged;
}

function indexFieldText(rawText: string | null | undefined, weight = 1): IndexedField {
  const normalized = normalizeSearchText(rawText);
  const tokens = new Set<string>();
  const stems = new Set<string>();
  const foldedStems = new Set<string>();

  if (!normalized) {
    return { normalized: '', weight, tokens, tokenList: [], stems, foldedStems };
  }

  // 1. Codes ZPF / identifiants contenant points ou tirets (ex: L.1.11.4, ANI.8, AP-74-1)
  const codeMatches = normalized.match(RE_CODE_TOKEN);
  if (codeMatches) {
    for (const code of codeMatches) {
      const cleanCode = code.startsWith('#') ? code.slice(1) : code;
      tokens.add(cleanCode);
      const compact = cleanCode.replace(/[.-]/g, '');
      if (compact.length >= 2) {
        tokens.add(compact);
      }
    }
  }

  // 2. Mots composés à trait d'union (ex: éco-pâturage -> ecopaturage, chauves-souris -> chauvesouris)
  const withoutElisions = normalized.replace(RE_ELISION, '$1');
  const compounds = withoutElisions.match(RE_HYPHEN_COMPOUND);
  if (compounds) {
    for (const comp of compounds) {
      const joined = comp.replace(/-/g, '');
      tokens.add(joined);
      const joinedStem = stemFrench(joined);
      stems.add(joinedStem);
      const folded = foldOrthography(joinedStem);
      if (folded) foldedStems.add(folded);
      // Forme singulière interne des composés courants (chauves-souris -> chauvesouris)
      const depluralizedParts = comp
        .split('-')
        .map((p) => (p.length >= 4 && p.endsWith('s') ? p.slice(0, -1) : p))
        .join('');
      if (depluralizedParts !== joined) {
        tokens.add(depluralizedParts);
        stems.add(stemFrench(depluralizedParts));
      }
    }
  }

  // 3. Mots individuels
  const words = withoutElisions.match(RE_WORD_TOKEN);
  if (words) {
    for (const w of words) {
      tokens.add(w);
      const stem = stemFrench(w);
      stems.add(stem);
      const folded = foldOrthography(stem) || foldOrthography(w);
      if (folded) foldedStems.add(folded);
    }
  }

  return {
    normalized,
    weight,
    tokens,
    tokenList: [...tokens],
    stems,
    foldedStems,
  };
}

/**
 * Analyse et normalise une requête utilisateur en jetons racinisés + expansions métier.
 */
export function parseSearchQuery(rawQuery: string | null | undefined): ParsedSearchQuery {
  const normalized = normalizeSearchText(rawQuery);
  if (!normalized) {
    return { normalized: '', tokens: [] };
  }

  const rawTokens: string[] = [];
  // Préserve d'abord les codes contenant un chiffre et un séparateur (L.1.11.4, ANI.8, AP-74-1)
  const remaining = normalized.replace(
    /#?[a-z0-9]+(?:[.-][a-z0-9]+)+/g,
    (match) => {
      if (/\d/.test(match)) {
        const clean = match.startsWith('#') ? match.slice(1) : match;
        rawTokens.push(clean);
        return ' ';
      }
      return match;
    },
  );

  const withoutElisions = remaining.replace(RE_ELISION, '$1');
  const wordMatches = withoutElisions.match(RE_WORD_TOKEN);
  if (wordMatches) {
    for (const w of wordMatches) {
      rawTokens.push(w);
    }
  }

  // Retire les mots-outils uniquement s'il reste au moins un terme porteur de sens
  const meaningful = rawTokens.filter((t) => !FRENCH_STOPWORDS.has(t));
  const effectiveTokens = meaningful.length > 0 ? meaningful : rawTokens;

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const tok of effectiveTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      deduped.push(tok);
    }
  }

  const tokens: ParsedQueryToken[] = deduped.map((raw) => {
    const compact = raw.replace(/[.-]/g, '');
    const isCodeLike = /\d/.test(raw) || raw.includes('.');
    const stem = isCodeLike ? raw : stemFrench(raw);
    const folded = isCodeLike ? '' : foldOrthography(stem) || foldOrthography(raw);
    const synonymStems = isCodeLike ? EMPTY_STEM_SET : expandQueryStems(raw, stem);
    return {
      raw,
      compact,
      isCodeLike,
      stem,
      folded,
      synonymStems,
    };
  });

  return { normalized, tokens };
}

/**
 * Calcule la distance de Damerau-Levenshtein bornée à `maxDist` (1 pour mots de 5-6 lettres,
 * 2 pour mots >= 7 lettres, ce qui couvre à la fois `vehicuel` et `aminaux` -> `animaux`).
 */
export function isWithinBoundedEditDistance(a: string, b: string, maxDist: number): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return false;
  if (a === b) return true;

  if (maxDist <= 1) {
    let i = 0;
    const minLen = la < lb ? la : lb;
    while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) {
      i += 1;
    }
    if (i === minLen) return true;
    if (
      la === lb &&
      i + 1 < la &&
      a.charCodeAt(i) === b.charCodeAt(i + 1) &&
      a.charCodeAt(i + 1) === b.charCodeAt(i)
    ) {
      return a.slice(i + 2) === b.slice(i + 2);
    }
    if (la === lb) return a.slice(i + 1) === b.slice(i + 1);
    if (la < lb) return a.slice(i) === b.slice(i + 1);
    return a.slice(i + 1) === b.slice(i);
  }

  // Programmation dynamique Damerau-Levenshtein avec sortie anticipée par ligne
  let prevPrevRow: number[] | null = null;
  let prevRow = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prevRow[j] = j;

  for (let i = 1; i <= la; i += 1) {
    const curRow = new Array<number>(lb + 1);
    curRow[0] = i;
    let rowMin = curRow[0];
    const ca = a.charCodeAt(i - 1);

    for (let j = 1; j <= lb; j += 1) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prevRow[j] + 1, curRow[j - 1] + 1, prevRow[j - 1] + cost);
      if (
        prevPrevRow &&
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        const trans = prevPrevRow[j - 2] + 1;
        if (trans < val) val = trans;
      }
      curRow[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return false;
    prevPrevRow = prevRow;
    prevRow = curRow;
  }

  return prevRow[lb] <= maxDist;
}

function scoreTokenOnField(
  qTok: ParsedQueryToken,
  field: IndexedField,
  allowFuzzyTypo: boolean,
): number {
  if (!field.normalized) return 0;

  // 1. Correspondance exacte de mot ou de code
  if (
    field.tokens.has(qTok.raw) ||
    (qTok.isCodeLike && qTok.compact.length >= 2 && field.tokens.has(qTok.compact))
  ) {
    return 100;
  }

  // 2. Même racine grammaticale française (ex: animal <-> animaux, végétal <-> végétaux, véhicule <-> véhicules)
  if (!qTok.isCodeLike && field.stems.has(qTok.stem)) {
    return 92;
  }

  // 3. Préfixe de mot ou de code (saisie en cours : "anim" -> "animaux", "l.1.11" -> "l.1.11.4")
  if (qTok.raw.length === 1) {
    const codePrefix = `${qTok.raw}.`;
    for (const tok of field.tokenList) {
      if (tok.startsWith(codePrefix)) return 80;
    }
    return 0;
  }

  for (const tok of field.tokenList) {
    if (tok.startsWith(qTok.raw)) {
      return 80;
    }
    if (qTok.isCodeLike && qTok.compact.length >= 2 && tok.startsWith(qTok.compact)) {
      return 78;
    }
  }

  // 4. Sous-chaîne interne sur terme d'au moins 4 caractères (ex: composé soudé ou référence partielle)
  if (qTok.raw.length >= 4 && field.normalized.includes(qTok.raw)) {
    return 68;
  }

  // 5. Variante orthographique / double consonne (ex: randonee -> randonnée, bivouaque -> bivouac)
  if (qTok.folded && field.foldedStems.has(qTok.folded)) {
    return 64;
  }

  // 6. Équivalence / expansion métier ZPF (ex: cheval -> Équins, vache -> Bovin, bruit -> sonore)
  if (qTok.synonymStems.size > 0) {
    for (const synStem of qTok.synonymStems) {
      if (field.stems.has(synStem)) {
        return 58;
      }
    }
  }

  // 7. Tolérance aux fautes de frappe (uniquement si le jeton n'a aucune correspondance directe dans l'index)
  if (allowFuzzyTypo && !qTok.isCodeLike && qTok.raw.length >= 5) {
    const maxDist = qTok.raw.length >= 7 ? 2 : 1;
    const c0 = qTok.raw.charCodeAt(0);
    const c1 = qTok.raw.charCodeAt(1);
    for (const tok of field.tokenList) {
      if (tok.length < 4 || /\d/.test(tok)) continue;
      if (Math.abs(tok.length - qTok.raw.length) > (maxDist === 2 ? 1 : 1)) continue;
      const t0 = tok.charCodeAt(0);
      const sameStart = t0 === c0 || (tok.length >= 2 && t0 === c1 && tok.charCodeAt(1) === c0);
      if (!sameStart) continue;
      if (
        isWithinBoundedEditDistance(qTok.raw, tok, maxDist) ||
        isWithinBoundedEditDistance(
          qTok.stem,
          stemFrench(tok),
          qTok.stem.length >= 6 ? maxDist : 1,
        )
      ) {
        return 45;
      }
    }
  }

  return 0;
}

/**
 * Index de recherche pré-calculé en mémoire sur une collection d'éléments typés.
 */
export class SearchIndex<T> {
  private readonly docs: IndexedDocument<T>[];
  private readonly vocabTokens = new Set<string>();
  private readonly vocabTokenList: string[] = [];
  private readonly vocabStems = new Set<string>();
  private readonly vocabFolded = new Set<string>();

  constructor(
    items: readonly T[],
    extractFields: (item: T) => ReadonlyArray<WeightedSearchField | string | null | undefined>,
  ) {
    this.docs = items.map((item, index) => {
      const rawFields = extractFields(item);
      const fields: IndexedField[] = [];
      for (const rf of rawFields) {
        if (!rf) continue;
        const indexed =
          typeof rf === 'string'
            ? indexFieldText(rf, 1)
            : indexFieldText(rf.text, rf.weight ?? 1);
        if (!indexed.normalized) continue;
        fields.push(indexed);
        for (const t of indexed.tokenList) this.vocabTokens.add(t);
        for (const s of indexed.stems) this.vocabStems.add(s);
        for (const f of indexed.foldedStems) this.vocabFolded.add(f);
      }
      return {
        item,
        index,
        primaryNormalized: fields[0]?.normalized ?? '',
        fields,
      };
    });
    this.vocabTokenList = [...this.vocabTokens];
  }

  get size(): number {
    return this.docs.length;
  }

  private tokenHasDirectMatchInVocab(qTok: ParsedQueryToken): boolean {
    if (this.vocabTokens.has(qTok.raw)) return true;
    if (qTok.isCodeLike && qTok.compact.length >= 2 && this.vocabTokens.has(qTok.compact)) {
      return true;
    }
    if (!qTok.isCodeLike && this.vocabStems.has(qTok.stem)) return true;
    if (qTok.folded && this.vocabFolded.has(qTok.folded)) return true;
    for (const syn of qTok.synonymStems) {
      if (this.vocabStems.has(syn)) return true;
    }
    if (qTok.raw.length >= 2) {
      for (const tok of this.vocabTokenList) {
        if (tok.startsWith(qTok.raw)) return true;
      }
    }
    return false;
  }

  private computeFuzzyFlags(parsed: ParsedSearchQuery): boolean[] {
    return parsed.tokens.map(
      (qTok) => !qTok.isCodeLike && qTok.raw.length >= 5 && !this.tokenHasDirectMatchInVocab(qTok),
    );
  }

  private scoreDoc(
    doc: IndexedDocument<T>,
    parsed: ParsedSearchQuery,
    fuzzyFlags: readonly boolean[],
  ): number {
    if (parsed.tokens.length === 0) return 1;
    if (doc.fields.length === 0) return 0;

    let total = 0;
    for (let ti = 0; ti < parsed.tokens.length; ti += 1) {
      const qTok = parsed.tokens[ti];
      const allowFuzzy = fuzzyFlags[ti];
      let bestForToken = 0;
      for (const field of doc.fields) {
        const base = scoreTokenOnField(qTok, field, allowFuzzy);
        if (base > 0) {
          const weighted = base * field.weight;
          if (weighted > bestForToken) {
            bestForToken = weighted;
          }
        }
      }
      if (bestForToken === 0) {
        return 0;
      }
      total += bestForToken;
    }

    let score = total / parsed.tokens.length;
    if (doc.primaryNormalized) {
      if (doc.primaryNormalized === parsed.normalized) {
        score += 60;
      } else if (doc.primaryNormalized.startsWith(parsed.normalized)) {
        score += 35;
      } else if (parsed.normalized.length >= 3 && doc.primaryNormalized.includes(parsed.normalized)) {
        score += 20;
      }
    }
    return score;
  }

  /**
   * Recherche et renvoie les éléments correspondants triés par pertinence décroissante.
   */
  search(rawQuery: string | null | undefined): SearchHit<T>[] {
    const parsed = parseSearchQuery(rawQuery);
    if (parsed.tokens.length === 0) {
      return this.docs.map((d) => ({ item: d.item, score: 1, index: d.index }));
    }

    const fuzzyFlags = this.computeFuzzyFlags(parsed);
    const hits: SearchHit<T>[] = [];
    for (const doc of this.docs) {
      const score = this.scoreDoc(doc, parsed, fuzzyFlags);
      if (score > 0) {
        hits.push({ item: doc.item, score, index: doc.index });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.index - b.index);
    return hits;
  }

  /**
   * Filtre et trie les éléments par pertinence décroissante (conserve l'ordre initial si requête vide).
   */
  filterRanked(rawQuery: string | null | undefined): T[] {
    const parsed = parseSearchQuery(rawQuery);
    if (parsed.tokens.length === 0) {
      return this.docs.map((d) => d.item);
    }
    return this.search(rawQuery).map((h) => h.item);
  }

  /**
   * Filtre les éléments en conservant leur ordre d'origine.
   */
  filterPreservingOrder(rawQuery: string | null | undefined): T[] {
    const parsed = parseSearchQuery(rawQuery);
    if (parsed.tokens.length === 0) {
      return this.docs.map((d) => d.item);
    }
    const fuzzyFlags = this.computeFuzzyFlags(parsed);
    const out: T[] = [];
    for (const doc of this.docs) {
      if (this.scoreDoc(doc, parsed, fuzzyFlags) > 0) {
        out.push(doc.item);
      }
    }
    return out;
  }

  /**
   * Renvoie l'ensemble des éléments correspondants (pratique pour un test d'appartenance en O(1)).
   */
  matchingSet(rawQuery: string | null | undefined): Set<T> {
    const parsed = parseSearchQuery(rawQuery);
    if (parsed.tokens.length === 0) {
      return new Set<T>(this.docs.map((d) => d.item));
    }
    const fuzzyFlags = this.computeFuzzyFlags(parsed);
    const matched = new Set<T>();
    for (const doc of this.docs) {
      if (this.scoreDoc(doc, parsed, fuzzyFlags) > 0) {
        matched.add(doc.item);
      }
    }
    return matched;
  }
}

/**
 * Helper ponctuel pour tester une requête pré-analysée sur un texte libre
 * (utile lorsqu'une collection est trop éphémère pour justifier un index dédié).
 */
export function matchesParsedQuery(
  parsed: ParsedSearchQuery,
  ...texts: ReadonlyArray<string | null | undefined>
): boolean {
  if (parsed.tokens.length === 0) return true;
  const field = indexFieldText(texts.filter(Boolean).join(' '), 1);
  if (!field.normalized) return false;
  return parsed.tokens.every((qTok) => scoreTokenOnField(qTok, field, true) > 0);
}

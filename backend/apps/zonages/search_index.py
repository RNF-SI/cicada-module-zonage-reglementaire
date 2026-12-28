"""
Index de recherche plein texte français pour le référentiel ZPF et les dispositions.

Gère la normalisation sans accents ni ligatures (œ/æ), la racinisation française
(animal <-> animaux, végétal <-> végétaux, travail <-> travaux, véhicule <-> véhicules...),
les synonymes métier ZPF (cheval -> Équins, vache -> Bovin, bruit -> sonore...),
la tolérance aux fautes de frappe et la génération d'expressions `tsquery` sécurisées
pour l'index PostgreSQL GIN `idx_mod_disp_search_fts`.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Iterable

from apps.referentiel import (
    ACTIVITES_BY_CODE,
    ACTIVITES_ZPF,
    QUALIFICATIFS_BY_CODE,
)
from apps.referentiel.nomenclatures import (
    ATTRIBUTS_TRANSVERSAUX,
    NOMENCLATURES,
    PRATIQUES_ASSOCIEES,
)

FRENCH_STOPWORDS: frozenset[str] = frozenset({
    'a', 'au', 'aux', 'ce', 'ces', 'cet', 'cette', 'comme', 'dans', 'de', 'des',
    'dont', 'du', 'en', 'est', 'et', 'etre', 'la', 'le', 'les', 'leur', 'leurs',
    'meme', 'memes', 'ne', 'ni', 'ou', 'par', 'pas', 'plus', 'pour', 'que', 'qui',
    'sa', 'ses', 'soit', 'son', 'sont', 'sur', 'tous', 'tout', 'toute', 'toutes',
    'un', 'une',
})

IRREGULAR_STEMS: dict[str, str] = {
    'travaux': 'travail',
    'coraux': 'corail',
    'baux': 'bail',
    'vitraux': 'vitrail',
    'emaux': 'email',
    'soupiraux': 'soupirail',
    'vantaux': 'vantail',
    'animaux': 'animal',
    'chevaux': 'cheval',
    'eaux': 'eau',
    'feux': 'feu',
    'lieux': 'lieu',
    'pieux': 'pieu',
    'jeux': 'jeu',
    'voeux': 'voeu',
    'yeux': 'oeil',
    'cieux': 'ciel',
    'aieux': 'aieul',
    'oeufs': 'oeuf',
    'boeufs': 'boeuf',
    'cailloux': 'caillou',
    'hiboux': 'hibou',
    'genoux': 'genou',
    'bijoux': 'bijou',
    'choux': 'chou',
    'joujoux': 'joujou',
    'poux': 'pou',
}

DERIVATIONAL_SUFFIXES: tuple[tuple[str, int, str], ...] = (
    ('issement', 4, ''),
    ('issante', 4, ''),
    ('issant', 4, ''),
    ('atoire', 4, ''),
    ('atrice', 4, ''),
    ('ateur', 4, ''),
    ('ation', 4, ''),
    ('ition', 4, ''),
    ('ution', 4, ''),
    ('ement', 4, ''),
    ('ette', 6, ''),
    ('iste', 4, ''),
    ('isme', 4, ''),
    ('ique', 5, ''),
    ('euse', 4, ''),
    ('eux', 4, ''),
    ('ante', 4, ''),
    ('ant', 4, ''),
    ('age', 4, ''),
    ('eur', 4, ''),
    ('ive', 4, ''),
    ('if', 4, ''),
    ('iere', 3, 'ier'),
    ('ale', 5, ''),
    ('al', 5, ''),
    ('erie', 4, ''),
    ('ade', 4, ''),
    ('ing', 4, ''),
    ('ee', 4, ''),
    ('ir', 4, ''),
)

SYMMETRIC_SYNONYM_GROUPS: tuple[tuple[str, ...], ...] = (
    ('animal', 'faune', 'faunistique'),
    ('vegetal', 'flore', 'floristique', 'plante', 'botanique'),
    ('equin', 'equide', 'equestre', 'cheval', 'poney', 'ane', 'cavalier', 'equitation'),
    ('bovin', 'vache', 'boeuf', 'veau', 'taureau', 'genisse'),
    ('ovin', 'mouton', 'brebis', 'agneau', 'belier'),
    ('caprin', 'chevre', 'bouc', 'chevreau'),
    ('porcin', 'porc', 'cochon', 'truie'),
    ('volaille', 'poule', 'poulet', 'avicole'),
    ('cervide', 'cerf', 'biche', 'chevreuil', 'daim'),
    ('chien', 'canin', 'canide'),
    ('cheptel', 'betail', 'troupeau'),
    ('velo', 'bicyclette', 'cycle', 'cyclisme', 'vtt', 'vae', 'cyclotourisme'),
    ('embarcation', 'bateau', 'navire', 'barque', 'canot'),
    ('bivouac', 'camping', 'campement', 'tente'),
    ('campingcar', 'caravane', 'fourgon', 'van'),
    ('cueillette', 'collecte', 'ramassage', 'recolte', 'prelevement'),
    ('bruit', 'sonore', 'sonorisation', 'acoustique'),
    ('lumiere', 'lumineux', 'eclairage'),
    ('dechet', 'ordure', 'poubelle', 'detritus', 'pollution'),
    ('feu', 'flamme', 'brulis', 'brulage', 'ecobuage', 'incendie', 'barbecue', 'rechaud'),
    ('randonnee', 'rando', 'balade', 'promenade', 'marche', 'pedestre'),
    ('baignade', 'natation', 'nage', 'nager'),
    ('chasse', 'cynegetique'),
    ('peche', 'halieutique'),
    ('sylvicole', 'sylviculture', 'foret', 'forestier'),
    ('agricole', 'agriculture'),
    ('photographie', 'photo', 'tournage', 'video', 'film', 'audiovisuel'),
    ('arme', 'fusil', 'carabine', 'munition'),
    ('mineral', 'roche', 'pierre', 'caillou', 'galet', 'cristal'),
    ('jetski', 'vnm'),
    ('chauvesouris', 'chiroptere'),
)

DIRECTED_CONCEPT_EXPANSIONS: dict[str, tuple[str, ...]] = {
    'voiture': ('automobile', 'vehicule', 'routier'),
    'auto': ('automobile', 'vehicule', 'routier'),
    'automobile': ('vehicule', 'routier'),
    'camion': ('vehicule', 'marchandise', 'routier'),
    'moto': ('motocycle', 'vehicule', 'motorise'),
    'motocross': ('motocycle', 'vehicule', 'motorise'),
    'quad': ('vehicule', 'motorise'),
    '4x4': ('vehicule', 'motorise'),
    'buggy': ('vehicule', 'motorise'),
    'scooter': ('cyclomoteur', 'vehicule'),
    'mobylette': ('cyclomoteur', 'vehicule'),
    'motoneige': ('neige', 'engin', 'motorise'),
    'avion': ('aeronef', 'survol', 'aerien', 'aviation'),
    'helicoptere': ('aeronef', 'survol', 'aerien', 'heliportage'),
    'helico': ('helicoptere', 'aeronef', 'survol', 'aerien', 'heliportage'),
    'ulm': ('aeronef', 'survol', 'aerien'),
    'drone': ('survol', 'telepilotage', 'aerien'),
    'parapente': ('survol', 'vol', 'aerien'),
    'planeur': ('survol', 'vol', 'aerien'),
    'deltaplane': ('survol', 'vol', 'aerien'),
    'montgolfiere': ('ballon', 'aerostat', 'survol', 'vol'),
    'kayak': ('pagaie', 'embarcation', 'navigation', 'nautique'),
    'canoe': ('pagaie', 'embarcation', 'navigation', 'nautique'),
    'paddle': ('pagaie', 'embarcation', 'navigation', 'nautique'),
    'aviron': ('rame', 'embarcation', 'navigation', 'nautique'),
    'voilier': ('voile', 'plaisance', 'embarcation', 'navigation'),
    'pedalo': ('pedale', 'embarcation', 'navigation'),
    'parking': ('stationnement',),
    'pieton': ('personne', 'pedestre', 'randonnee'),
    'aveugle': ('voyant', 'chien'),
    'malvoyant': ('voyant', 'chien'),
    'champignon': ('fonge', 'cueillette', 'collecte'),
    'fleur': ('plante', 'vegetal', 'cueillette'),
    'arbre': ('bois', 'forestier', 'vegetal'),
    'oiseau': ('faune', 'animal', 'ornithologique'),
    'poisson': ('peche', 'pisciculture', 'aquatique', 'alevinage'),
    'insecte': ('faune', 'animal', 'entomologique'),
}

RE_CODE_TOKEN = re.compile(r'#?[a-z0-9]+(?:[.-][a-z0-9]+)+')
RE_HYPHEN_COMPOUND = re.compile(r'[a-z]{2,}(?:-[a-z0-9]{2,})+')
RE_ELISION = re.compile(r"(^|[^a-z0-9])(?:d|l|qu|n|s|c|m|t|j)'(?=[a-z])")
RE_WORD_TOKEN = re.compile(r'[a-z0-9]+')
RE_SAFE_TSQUERY_WORD = re.compile(r'^[a-z0-9]{2,40}$')
RE_TRAILING_DOUBLE_CONSONANT = re.compile(r'([lntsrpmf])\1$')
RE_REPEATED_CONSONANTS = re.compile(r'([bcdfghjklmnpqrstvwxz])\1+')
RE_HARD_C = re.compile(r'c(?=[aou]|$)')
RE_4X4 = re.compile(r'\b4\s*x\s*4\b')


def normalize_search_text(raw: Any) -> str:
    if not raw:
        return ''
    text = (
        str(raw)
        .lower()
        .replace('œ', 'oe')
        .replace('æ', 'ae')
        .replace('ß', 'ss')
        .replace('’', "'")
        .replace('‘', "'")
        .replace('–', '-')
        .replace('—', '-')
    )
    decomposed = unicodedata.normalize('NFD', text)
    stripped = ''.join(ch for ch in decomposed if unicodedata.category(ch) != 'Mn')
    stripped = RE_4X4.sub('4x4', stripped)
    return ' '.join(stripped.split())


def stem_french(raw_word: str) -> str:
    word = raw_word
    if len(word) <= 2 or any(ch.isdigit() for ch in word):
        return word

    if word in IRREGULAR_STEMS:
        return IRREGULAR_STEMS[word]

    if word.endswith('eaux') and len(word) >= 5:
        word = word[:-1]
    elif word.endswith('aux') and len(word) >= 5:
        word = f'{word[:-3]}al'
    elif word.endswith('s') and len(word) >= 4 and not word.endswith('us'):
        word = word[:-1]

    if word in IRREGULAR_STEMS:
        return IRREGULAR_STEMS[word]

    stripped = False
    for suffix, min_stem, replacement in DERIVATIONAL_SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= min_stem:
            word = f'{word[:-len(suffix)]}{replacement}'
            stripped = True
            break

    if (
        not stripped
        and word.endswith('er')
        and not word.endswith('ier')
        and word not in ('danger', 'hiver')
        and len(word) - 2 >= 4
    ):
        word = word[:-2]

    if word.endswith('e') and len(word) >= 4:
        word = word[:-1]

    if len(word) >= 5 and word.endswith('gu'):
        word = word[:-1]
    elif len(word) >= 5 and word.endswith('qu'):
        word = f'{word[:-2]}c'

    if len(word) >= 4:
        word = RE_TRAILING_DOUBLE_CONSONANT.sub(r'\1', word)

    return word


def fold_orthography(word: str) -> str:
    if len(word) < 5 or any(ch.isdigit() for ch in word):
        return ''
    folded = (
        word.replace('ph', 'f')
        .replace('qu', 'k')
        .replace('ck', 'k')
    )
    folded = RE_HARD_C.sub('k', folded).replace('y', 'i')
    return RE_REPEATED_CONSONANTS.sub(r'\1', folded)


def is_within_bounded_edit_distance(a: str, b: str, max_dist: int) -> bool:
    la, lb = len(a), len(b)
    if abs(la - lb) > max_dist:
        return False
    if a == b:
        return True
    if max_dist <= 1:
        i = 0
        min_len = la if la < lb else lb
        while i < min_len and a[i] == b[i]:
            i += 1
        if i == min_len:
            return True
        if la == lb and i + 1 < la and a[i] == b[i + 1] and a[i + 1] == b[i]:
            return a[i + 2:] == b[i + 2:]
        if la == lb:
            return a[i + 1:] == b[i + 1:]
        if la < lb:
            return a[i:] == b[i + 1:]
        return a[i + 1:] == b[i:]

    prev_prev: list[int] | None = None
    prev = list(range(lb + 1))
    for i in range(1, la + 1):
        cur = [i] + [0] * lb
        ca = a[i - 1]
        for j in range(1, lb + 1):
            cb = b[j - 1]
            cost = 0 if ca == cb else 1
            val = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            if prev_prev is not None and i > 1 and j > 1 and ca == b[j - 2] and a[i - 2] == cb:
                val = min(val, prev_prev[j - 2] + 1)
            cur[j] = val
        if min(cur) > max_dist:
            return False
        prev_prev = prev
        prev = cur
    return prev[lb] <= max_dist


def _build_synonym_maps() -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    stem_map: dict[str, set[str]] = {}
    word_map: dict[str, set[str]] = {}

    def link(src_stem: str, tgt_stem: str, tgt_word: str) -> None:
        if src_stem and tgt_stem and src_stem != tgt_stem:
            stem_map.setdefault(src_stem, set()).add(tgt_stem)
        if src_stem and tgt_word:
            word_map.setdefault(src_stem, set()).add(tgt_word)

    for group in SYMMETRIC_SYNONYM_GROUPS:
        norm_words = [normalize_search_text(w) for w in group]
        stems = [stem_french(w) for w in norm_words]
        for s1 in stems:
            for s2, w2 in zip(stems, norm_words):
                link(s1, s2, w2)

    for source, targets in DIRECTED_CONCEPT_EXPANSIONS.items():
        src_norm = normalize_search_text(source)
        src_stem = stem_french(src_norm)
        for target in targets:
            tgt_norm = normalize_search_text(target)
            tgt_stem = stem_french(tgt_norm)
            link(src_stem, tgt_stem, tgt_norm)
            link(src_norm, tgt_stem, tgt_norm)

    return stem_map, word_map


SYNONYM_STEMS_MAP, SYNONYM_WORDS_MAP = _build_synonym_maps()


@dataclass(frozen=True)
class ParsedQueryToken:
    raw: str
    compact: str
    is_code_like: bool
    stem: str
    folded: str
    synonym_stems: frozenset[str]
    synonym_words: frozenset[str]


@dataclass(frozen=True)
class IndexedField:
    normalized: str
    weight: float
    tokens: frozenset[str]
    stems: frozenset[str]
    folded_stems: frozenset[str]


def _index_field_text(raw_text: str, weight: float = 1.0) -> IndexedField:
    normalized = normalize_search_text(raw_text)
    if not normalized:
        return IndexedField('', weight, frozenset(), frozenset(), frozenset())

    tokens: set[str] = set()
    stems: set[str] = set()
    folded_stems: set[str] = set()

    for code in RE_CODE_TOKEN.findall(normalized):
        clean_code = code[1:] if code.startswith('#') else code
        tokens.add(clean_code)
        compact = clean_code.replace('.', '').replace('-', '')
        if len(compact) >= 2:
            tokens.add(compact)

    without_elisions = RE_ELISION.sub(r'\1', normalized)
    for comp in RE_HYPHEN_COMPOUND.findall(without_elisions):
        joined = comp.replace('-', '')
        tokens.add(joined)
        j_stem = stem_french(joined)
        stems.add(j_stem)
        folded = fold_orthography(j_stem)
        if folded:
            folded_stems.add(folded)
        deplural = ''.join(p[:-1] if len(p) >= 4 and p.endswith('s') else p for p in comp.split('-'))
        if deplural != joined:
            tokens.add(deplural)
            stems.add(stem_french(deplural))

    for word in RE_WORD_TOKEN.findall(without_elisions):
        tokens.add(word)
        stem = stem_french(word)
        stems.add(stem)
        folded = fold_orthography(stem) or fold_orthography(word)
        if folded:
            folded_stems.add(folded)

    return IndexedField(
        normalized=normalized,
        weight=weight,
        tokens=frozenset(tokens),
        stems=frozenset(stems),
        folded_stems=frozenset(folded_stems),
    )


def parse_search_query(raw_query: str) -> tuple[str, list[ParsedQueryToken]]:
    normalized = normalize_search_text(raw_query)
    if not normalized:
        return '', []

    raw_tokens: list[str] = []

    def _extract_code(match: re.Match[str]) -> str:
        val = match.group(0)
        if any(ch.isdigit() for ch in val):
            raw_tokens.append(val[1:] if val.startswith('#') else val)
            return ' '
        return val

    remaining = RE_CODE_TOKEN.sub(_extract_code, normalized)
    without_elisions = RE_ELISION.sub(r'\1', remaining)
    raw_tokens.extend(RE_WORD_TOKEN.findall(without_elisions))

    meaningful = [t for t in raw_tokens if t not in FRENCH_STOPWORDS]
    effective = meaningful if meaningful else raw_tokens

    deduped: list[str] = []
    seen: set[str] = set()
    for tok in effective:
        if tok not in seen:
            seen.add(tok)
            deduped.append(tok)

    parsed: list[ParsedQueryToken] = []
    for raw in deduped:
        compact = raw.replace('.', '').replace('-', '')
        is_code = any(ch.isdigit() for ch in raw) or '.' in raw
        stem = raw if is_code else stem_french(raw)
        folded = '' if is_code else (fold_orthography(stem) or fold_orthography(raw))
        syn_stems: set[str] = set()
        syn_words: set[str] = set()
        if not is_code:
            syn_stems.update(SYNONYM_STEMS_MAP.get(stem, ()))
            syn_stems.update(SYNONYM_STEMS_MAP.get(raw, ()))
            syn_words.update(SYNONYM_WORDS_MAP.get(stem, ()))
            syn_words.update(SYNONYM_WORDS_MAP.get(raw, ()))
        parsed.append(
            ParsedQueryToken(
                raw=raw,
                compact=compact,
                is_code_like=is_code,
                stem=stem,
                folded=folded,
                synonym_stems=frozenset(syn_stems),
                synonym_words=frozenset(syn_words),
            )
        )
    return normalized, parsed


def _score_token_on_field(q_tok: ParsedQueryToken, field: IndexedField, allow_fuzzy: bool) -> float:
    if not field.normalized:
        return 0.0
    if q_tok.raw in field.tokens or (q_tok.is_code_like and len(q_tok.compact) >= 2 and q_tok.compact in field.tokens):
        return 100.0
    if not q_tok.is_code_like and q_tok.stem in field.stems:
        return 92.0
    if len(q_tok.raw) == 1:
        prefix = f'{q_tok.raw}.'
        if any(tok.startswith(prefix) for tok in field.tokens):
            return 80.0
        return 0.0
    for tok in field.tokens:
        if tok.startswith(q_tok.raw):
            return 80.0
        if q_tok.is_code_like and len(q_tok.compact) >= 2 and tok.startswith(q_tok.compact):
            return 78.0
    if len(q_tok.raw) >= 4 and q_tok.raw in field.normalized:
        return 68.0
    if q_tok.folded and q_tok.folded in field.folded_stems:
        return 64.0
    if q_tok.synonym_stems and any(syn in field.stems for syn in q_tok.synonym_stems):
        return 58.0
    if allow_fuzzy and not q_tok.is_code_like and len(q_tok.raw) >= 5:
        max_dist = 2 if len(q_tok.raw) >= 7 else 1
        c0, c1 = q_tok.raw[0], q_tok.raw[1]
        for tok in field.tokens:
            if len(tok) < 4 or any(ch.isdigit() for ch in tok):
                continue
            if abs(len(tok) - len(q_tok.raw)) > 1:
                continue
            same_start = tok[0] == c0 or (len(tok) >= 2 and tok[0] == c1 and tok[1] == c0)
            if not same_start:
                continue
            if is_within_bounded_edit_distance(q_tok.raw, tok, max_dist) or is_within_bounded_edit_distance(
                q_tok.stem, stem_french(tok), max_dist if len(q_tok.stem) >= 6 else 1
            ):
                return 45.0
    return 0.0


class SearchIndex:
    """Index de recherche français pré-calculé en mémoire."""

    def __init__(self, entries: Iterable[tuple[Any, list[tuple[str, float]]]]) -> None:
        self._docs: list[tuple[Any, list[IndexedField]]] = []
        self._vocab_tokens: set[str] = set()
        self._vocab_stems: set[str] = set()
        self._vocab_folded: set[str] = set()

        for item, raw_fields in entries:
            indexed_fields: list[IndexedField] = []
            for text, weight in raw_fields:
                if not text:
                    continue
                f = _index_field_text(text, weight)
                if not f.normalized:
                    continue
                indexed_fields.append(f)
                self._vocab_tokens.update(f.tokens)
                self._vocab_stems.update(f.stems)
                self._vocab_folded.update(f.folded_stems)
            self._docs.append((item, indexed_fields))

    def _has_direct_vocab_match(self, q_tok: ParsedQueryToken) -> bool:
        if q_tok.raw in self._vocab_tokens:
            return True
        if q_tok.is_code_like and len(q_tok.compact) >= 2 and q_tok.compact in self._vocab_tokens:
            return True
        if not q_tok.is_code_like and q_tok.stem in self._vocab_stems:
            return True
        if q_tok.folded and q_tok.folded in self._vocab_folded:
            return True
        if any(syn in self._vocab_stems for syn in q_tok.synonym_stems):
            return True
        if len(q_tok.raw) >= 2 and any(tok.startswith(q_tok.raw) for tok in self._vocab_tokens):
            return True
        return False

    def suggest_vocab_corrections(self, q_tok: ParsedQueryToken, limit: int = 4) -> list[str]:
        """Suggère les mots connus du vocabulaire ZPF proches d'un jeton contenant une faute."""
        if q_tok.is_code_like or len(q_tok.raw) < 5 or self._has_direct_vocab_match(q_tok):
            return []
        max_dist = 2 if len(q_tok.raw) >= 7 else 1
        matches: list[str] = []
        c0, c1 = q_tok.raw[0], q_tok.raw[1]
        for tok in sorted(self._vocab_tokens):
            if len(tok) < 4 or any(ch.isdigit() for ch in tok):
                continue
            if abs(len(tok) - len(q_tok.raw)) > 1:
                continue
            same_start = tok[0] == c0 or (len(tok) >= 2 and tok[0] == c1 and tok[1] == c0)
            if not same_start:
                continue
            if is_within_bounded_edit_distance(q_tok.raw, tok, max_dist) or is_within_bounded_edit_distance(
                q_tok.stem, stem_french(tok), max_dist if len(q_tok.stem) >= 6 else 1
            ):
                matches.append(tok)
                if len(matches) >= limit:
                    break
        return matches

    def fold_vocab_matches(self, q_tok: ParsedQueryToken, limit: int = 4) -> list[str]:
        """Renvoie les racines du vocabulaire ayant la même clé orthographique repliée."""
        if not q_tok.folded or q_tok.is_code_like:
            return []
        out: list[str] = []
        for stem in sorted(self._vocab_stems):
            if fold_orthography(stem) == q_tok.folded:
                out.append(stem)
                if len(out) >= limit:
                    break
        return out

    def matching_items(self, raw_query: str) -> list[Any]:
        _, tokens = parse_search_query(raw_query)
        if not tokens:
            return [item for item, _ in self._docs]

        fuzzy_flags = [
            not qt.is_code_like and len(qt.raw) >= 5 and not self._has_direct_vocab_match(qt)
            for qt in tokens
        ]
        scored: list[tuple[float, int, Any]] = []
        for idx, (item, fields) in enumerate(self._docs):
            if not fields:
                continue
            total = 0.0
            matched_all = True
            for qt, allow_fuzzy in zip(tokens, fuzzy_flags):
                best = 0.0
                for f in fields:
                    sc = _score_token_on_field(qt, f, allow_fuzzy) * f.weight
                    if sc > best:
                        best = sc
                if best <= 0.0:
                    matched_all = False
                    break
                total += best
            if matched_all:
                scored.append((total / len(tokens), idx, item))
        scored.sort(key=lambda entry: (-entry[0], entry[1]))
        return [item for _, _, item in scored]


def _build_referentiel_code_index() -> SearchIndex:
    entries: list[tuple[str, list[tuple[str, float]]]] = []
    for act in ACTIVITES_ZPF:
        entries.append((
            str(act['code']),
            [
                (str(act['code']), 3.5),
                (str(act.get('libelle') or ''), 3.0),
                (str(act.get('exemples') or ''), 1.8),
                (str(act.get('definition') or ''), 1.0),
            ],
        ))
    for theme in NOMENCLATURES.get('THEME', []):
        entries.append((
            str(theme['code']),
            [(str(theme.get('label') or theme['code']), 3.0)],
        ))
    for attr in ATTRIBUTS_TRANSVERSAUX:
        entries.append((
            str(attr['code']),
            [
                (f"{attr['code']} {attr['valeur']}", 3.0),
                (f"{attr['attribut']} {attr.get('parent_valeur', '')}", 2.4),
                (str(attr.get('description') or ''), 1.2),
            ],
        ))
    for prat in PRATIQUES_ASSOCIEES:
        entries.append((
            str(prat['code']),
            [
                (f"{prat['code']} {prat['valeur']}", 3.0),
                (f"{prat['attribut']} {prat.get('branche_label', '')}", 2.2),
            ],
        ))
    return SearchIndex(entries)


REFERENTIEL_CODE_INDEX: SearchIndex = _build_referentiel_code_index()


def find_matching_referentiel_codes(query: str) -> list[str]:
    """Renvoie la liste des codes ZPF (activités, thèmes, qualificatifs) correspondant à la requête."""
    if not (query or '').strip():
        return []
    return REFERENTIEL_CODE_INDEX.matching_items(query)


def build_pg_tsquery_expr(query: str) -> str:
    """
    Construit une expression booléenne `to_tsquery('pg_catalog.french', ...)` sécurisée
    (uniquement jetons `[a-z0-9]+:*` joints par `|` et `&`) intégrant la racine, les synonymes ZPF
    et la correction orthographique sur le vocabulaire connu.
    """
    _, tokens = parse_search_query(query)
    if not tokens:
        return ''

    groups: list[str] = []
    for qt in tokens:
        candidates: list[str] = []
        folded_matches = REFERENTIEL_CODE_INDEX.fold_vocab_matches(qt)
        typo_matches = REFERENTIEL_CODE_INDEX.suggest_vocab_corrections(qt)
        typo_stems = [stem_french(t) for t in typo_matches]
        for word in (
            qt.raw,
            qt.compact,
            qt.stem,
            *folded_matches,
            *typo_matches,
            *typo_stems,
            *sorted(qt.synonym_words),
        ):
            if RE_SAFE_TSQUERY_WORD.fullmatch(word) and word not in candidates:
                candidates.append(word)
        if not candidates:
            continue
        if len(candidates) == 1:
            groups.append(f'{candidates[0]}:*')
        else:
            groups.append('(' + ' | '.join(f'{c}:*' for c in candidates[:14]) + ')')
    return ' & '.join(groups)


def matches_disposition_row(row: dict[str, Any], query: str) -> bool:
    """
    Évalue en mémoire si une ligne `t_disposition` correspond à `query` avec la même
    logique d'indexation française que PostgreSQL + le référentiel ZPF.
    """
    _, tokens = parse_search_query(query)
    if not tokens:
        return True

    raw_portees = row.get('portees')
    if isinstance(raw_portees, str):
        try:
            raw_portees = json.loads(raw_portees)
        except json.JSONDecodeError:
            raw_portees = []
    if not isinstance(raw_portees, list):
        raw_portees = []

    raw_attrs = row.get('attributs')
    if isinstance(raw_attrs, str):
        try:
            raw_attrs = json.loads(raw_attrs)
        except json.JSONDecodeError:
            raw_attrs = []
    if not isinstance(raw_attrs, list):
        raw_attrs = []

    codes: list[str] = []
    if row.get('code_portee'):
        codes.append(str(row['code_portee']))
    for p in raw_portees:
        if isinstance(p, dict) and p.get('code_portee'):
            codes.append(str(p['code_portee']))
    for a in raw_attrs:
        if isinstance(a, dict) and a.get('code'):
            codes.append(str(a['code']))

    ref_texts: list[str] = []
    for code in codes:
        act = ACTIVITES_BY_CODE.get(code)
        if act:
            ref_texts.append(f"{act['code']} {act['libelle']} {act.get('exemples', '')}")
        qual = QUALIFICATIFS_BY_CODE.get(code)
        if qual:
            ref_texts.append(
                f"{qual['code']} {qual['attribut']} {qual.get('parent_valeur', '')} {qual['valeur']} {qual.get('description', '')}"
            )

    attrs_text = ' '.join(
        f"{a.get('attribut', '')} {a.get('valeur', '')} {a.get('code', '')}"
        for a in raw_attrs
        if isinstance(a, dict)
    )
    haystack = ' '.join([
        str(row.get('code_portee') or ''),
        ' '.join(codes),
        ' '.join(ref_texts),
        attrs_text,
        str(row.get('verbatim') or ''),
        str(row.get('article') or ''),
        str(row.get('alinea') or ''),
        str(row.get('regime') or ''),
        str(row.get('condition_temporelle') or ''),
        str(row.get('condition_quantitative') or ''),
        str(row.get('condition_autre') or ''),
    ])

    idx = SearchIndex([(True, [(haystack, 1.0)])])
    return bool(idx.matching_items(query))

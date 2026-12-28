export type ThemeColor = 'primary' | 'terra-cotta' | 'salmon' | 'yellow';
export type ModuleViewMode = 'home' | 'explorer' | 'saisie' | 'texte-detail';
export type TabName = 'textes' | 'zones' | 'dispositions';
export type TexteDetailSection =
  | 'overview'
  | 'zones'
  | 'dispositions'
  | 'arborescence'
  | 'edit-texte'
  | 'exports'
  | 'settings';
export type ExportFormat = 'geojson' | 'kml' | 'zones-csv' | 'docx' | 'csv' | 'xlsx';
export type ImportMode = 'create' | 'add' | 'replace';
export type IntegrationStatusFilter = 'all' | 'in_progress' | 'validated';
export type TypePortee = 'Activité' | 'Thème' | 'Qualificatif';
export type LogicalConnector = 'ET' | 'OU';
export type AccessStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired' | 'none';
export type EditSource =
  | 'super_admin'
  | 'referent_og'
  | 'referent_og_reg'
  | 'referent_site_cicada'
  | 'referent_site_reg'
  | 'owner'
  | '';
export type TagVariant = 'primary' | 'success' | 'info' | 'warning' | 'danger' | 'terra' | 'salmon' | 'neutral';

export interface DbStatus {
  engine: string;
  database: string;
  role: string;
  schema: string;
  postgis?: string;
  cicada_sites_sql_ro?: number;
}

export interface ModuleStats {
  nb_textes: number;
  nb_zones: number;
  nb_dispositions: number;
  nb_exceptions: number;
  nb_activites_zpf: number;
}

export interface ActiveRole {
  type:
    | 'super_admin'
    | 'referent_og'
    | 'referent_og_reg'
    | 'referent_site_cicada'
    | 'referent_site_reg'
    | string;
  label: string;
  scope: string;
  id_organisme: number | null;
  id_site: number | null;
}

export interface ModuleAccess {
  requires_access: boolean;
  is_super_admin: boolean;
  has_global_access: boolean;
  has_global_write: boolean;
  can_write_any: boolean;
  is_org_admin?: boolean;
  accessible_site_ids?: number[];
  editable_site_ids?: number[];
  editable_og_ids?: number[];
  referent_site_ids?: number[];
  approved_og_ids?: number[];
  approved_site_ids?: number[];
  active_roles?: ActiveRole[];
}

export interface ModuleContext {
  module_code: string;
  base_path: string;
  host_origin?: string;
  max_upload_mb?: number;
  user_id: string;
  user_name: string;
  role_level: string;
  role_label: string;
  id_organisme?: number | null;
  nom_organisme: string;
  hostname: string;
  bridge_active: boolean;
  db: DbStatus;
  isolation_notice: string;
  stats: ModuleStats;
  access: ModuleAccess;
}

export interface NomenclatureItem {
  code: string;
  label: string;
  detail?: string;
  variant?: TagVariant;
}

export interface ActiviteZpf {
  code: string;
  niveau: number;
  parent: string;
  libelle: string;
  definition: string;
  exemples: string;
  milieux: string[];
}

export interface AttributTransversal {
  attribut: string;
  code: string;
  valeur: string;
  description: string;
  niveau?: number;
  parent_code?: string;
  parent_valeur?: string;
}

export interface PratiqueAssociee {
  branche: string;
  branche_label: string;
  attribut: string;
  code: string;
  valeur: string;
}

export interface QualificatifRef {
  attribut: string;
  code: string;
  valeur: string;
  description?: string;
  niveau?: number;
  parent_code?: string;
  parent_valeur?: string;
  branche?: string;
  branche_label?: string;
  type: 'transversal' | 'pratique';
}

export interface ReferentielPayload {
  nomenclatures: {
    TYPE_REGLEMENTATION: NomenclatureItem[];
    TYPE_TEXTE: NomenclatureItem[];
    AUTORITE: NomenclatureItem[];
    STATUT_TEXTE: NomenclatureItem[];
    REGIME: NomenclatureItem[];
    TYPE_PORTEE: NomenclatureItem[];
    THEME: NomenclatureItem[];
    [key: string]: NomenclatureItem[];
  };
  activites_zpf: ActiviteZpf[];
  attributs_transversaux: AttributTransversal[];
  pratiques_associees: PratiqueAssociee[];
  matrice_theme_zpf: Record<string, string[]>;
}

export interface CicadaSite {
  id_site: number;
  nom_site: string;
  type_site?: string;
  id_inpn?: string;
  geom?: GeoJSONGeometry | null;
}

export interface CicadaPlan {
  id_pg?: number;
  nom?: string;
  [key: string]: unknown;
}

export interface CicadaBridgeResponse<T> {
  available: boolean;
  items: T[];
}

export interface GeoJSONGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: GeoJSONGeometry[];
}

export interface TexteZoneRef {
  id_zone: number;
  nom_zone: string;
}

export interface TexteSiteRef {
  id_site: number;
  nom_site: string;
}

export interface Texte {
  id_texte: number;
  id_site: number | null;
  site_ids?: number[];
  sites?: TexteSiteRef[];
  nom_site?: string;
  couvre_site_entier?: boolean;
  type_reglementation: string;
  nom_reglementation: string;
  type_texte: string;
  titre_texte: string;
  ref: string;
  url: string;
  document: string;
  autorite: string;
  statut_texte: string;
  permanent_temporaire: boolean;
  date_signature: string;
  date_publication: string;
  date_entree_vigueur: string;
  date_fin: string;
  periode: string;
  id_texte_modifie: number | null;
  auteur_saisie: string;
  date_validation: string;
  validateur: string;
  is_validated?: boolean;
  is_locked?: boolean;
  zones: TexteZoneRef[];
  zone_ids: number[];
  nb_zones: number;
  nb_dispositions: number;
  can_edit?: boolean;
  is_referent?: boolean;
  is_creator?: boolean;
  edit_source?: EditSource | string;
  created_by_id?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface TextePayload {
  nom_reglementation: string;
  titre_texte: string;
  type_reglementation: string;
  type_texte: string;
  autorite: string;
  statut_texte: string;
  id_site: string | number | null;
  site_ids: number[];
  couvre_site_entier: boolean;
  site_geoms?: Record<number, { nom_site: string; geom: GeoJSONGeometry | null }>;
  ref: string;
  url: string;
  permanent_temporaire: boolean;
  date_fin: string;
  periode: string;
  date_signature: string;
  date_publication: string;
  date_entree_vigueur: string;
  id_texte_modifie: string | number | null;
  abroger_texte_precedent?: boolean;
  auteur_saisie: string;
}

export interface PendingRoleRequestItem {
  request_id?: number | null;
  role_type: 'referent_og_reg' | 'referent_site_reg' | string;
  role_label: string;
  resource_id: string;
  resource_label: string;
  id_organisme: number | null;
  nom_organisme: string;
  id_site: number | null;
  nom_site: string;
  in_user_organisme: boolean;
  access_status: AccessStatus;
  justification?: string;
  requested_at?: string;
}

export interface RequestableOrganismeItem {
  id_organisme: number;
  nom_organisme: string;
  resource_id: string;
  resource_label: string;
  is_user_organisme: boolean;
  nb_sites: number;
  access_status?: AccessStatus;
  decided_at?: string;
  decision_comment?: string;
}

export interface RequestableSiteItem {
  id_site: number;
  nom_site: string;
  id_organisme: number | null;
  nom_organisme: string;
  in_user_organisme: boolean;
  nb_textes: number;
  resource_id: string;
  resource_label: string;
  access_status?: AccessStatus;
  decided_at?: string;
  decision_comment?: string;
}

export interface AccessCatalogResponse {
  requires_access: boolean;
  has_global_write: boolean;
  can_write_any: boolean;
  active_roles: ActiveRole[];
  pending_requests: PendingRoleRequestItem[];
  requestable_organismes: RequestableOrganismeItem[];
  requestable_sites: RequestableSiteItem[];
}

export interface ZoneTexteRef {
  id_texte: number;
  nom_reglementation: string;
}

export interface Zone {
  id_zone: number;
  nom_zone: string;
  description: string;
  geom: string | null;
  geom_json: GeoJSONGeometry | null;
  surface_ha: number | null;
  source_site_id?: number | null;
  textes: ZoneTexteRef[];
  texte_ids: number[];
  nb_dispositions: number;
  can_edit?: boolean;
  can_delete?: boolean;
  is_referent?: boolean;
  is_locked?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ZonePayload {
  nom_zone: string;
  description: string;
  geom: string;
  texte_ids: number[];
  source_site_id?: number | null;
}

export type SitesDisplayMode = 'reference' | 'zone';

export interface DispositionAttribut {
  attribut: string;
  code: string;
  valeur: string;
  type: 'transversal' | 'pratique' | string;
  connecteur?: LogicalConnector | null;
}

export interface DispositionZoneRef {
  id_zone: number;
  nom_zone: string;
}

export interface DispositionParentPorteeRef {
  type_portee: TypePortee;
  code_portee: string;
}

export interface DispositionParentTargetOption {
  key: string;
  type_portee: TypePortee;
  code_portee: string;
  label: string;
}

export interface ExceptionParentTargetInfo {
  isComposite: boolean;
  isSubset: boolean;
  totalCount: number;
  targets: DispositionParentTargetOption[];
  badgeLabel: string;
  fullLabel: string;
}

export interface Disposition {
  id_disposition: number;
  id_texte: number;
  type_portee: TypePortee | '';
  code_portee: string;
  portees?: DispositionPorteeSelection[];
  portees_parentes?: DispositionParentPorteeRef[];
  regime: string;
  attributs: DispositionAttribut[];
  zones: DispositionZoneRef[];
  zone_ids: number[];
  condition_temporelle: string;
  condition_quantitative: string;
  condition_autre: string;
  article: string;
  alinea: string;
  verbatim: string;
  id_disposition_parente: number | null;
  id_groupe_exception?: string | null;
  can_edit?: boolean;
  is_locked?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface DispositionPorteeSelection {
  type_portee: TypePortee;
  code_portee: string;
  connecteur?: LogicalConnector | null;
  open_parens?: number;
  close_parens?: number;
}

export interface DispositionPayload {
  id_texte: number;
  type_portee: TypePortee | '';
  code_portee: string;
  codes_portee: string[];
  portees?: DispositionPorteeSelection[];
  regime: string;
  attributs: DispositionAttribut[];
  zone_ids: number[];
  condition_temporelle: string;
  condition_quantitative: string;
  condition_autre: string;
  article: string;
  alinea: string;
  verbatim: string;
  id_disposition_parente: string | number | null;
  portees_parentes?: DispositionParentPorteeRef[];
  parent_ids?: number[];
  per_parent_portees?: Record<string, DispositionPorteeSelection[]>;
  per_parent_portees_parentes?: Record<string, DispositionParentPorteeRef[]>;
}

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface ChoiceDialogOptions {
  title?: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  alternateLabel: string;
  danger?: boolean;
}

export interface ToastState {
  message: string;
  isError: boolean;
  visible: boolean;
}

export interface TagBadgeConfig {
  variant: TagVariant;
  icon: string;
  label: string;
}

export interface ImportColumnSpec {
  key: string;
  header: string;
  required: boolean;
  width?: number;
  help: string;
  options?: string[];
}

export interface ImportSheetSpec {
  key: 'dispositions';
  name: string;
  description: string;
  columns: ImportColumnSpec[];
}

export interface ImportSchemaResponse {
  format_version: string;
  sheets: ImportSheetSpec[];
}

export interface ImportIssue {
  level: 'error' | 'warning';
  sheet: string;
  row: number | null;
  column: string;
  message: string;
}

export interface ImportParsedRow {
  _row?: number;
  [key: string]: string | number | undefined;
}

export interface ImportParsedData {
  dispositions: ImportParsedRow[];
}

export interface ImportSummary {
  dispositions: number;
  exceptions: number;
}

export interface ImportValidationReport {
  can_import: boolean;
  n_errors: number;
  n_warnings: number;
  issues: ImportIssue[];
  summary: ImportSummary;
  detected_format?: 'xlsx' | 'xls' | 'csv' | string;
  data?: ImportParsedData;
  detail?: string;
}

export interface ImportExecuteResult {
  status: string;
  summary: ImportSummary;
  total: number;
  detected_format?: string;
  texte?: Texte;
}

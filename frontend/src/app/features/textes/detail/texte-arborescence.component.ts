import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';

import {
  ARBO_COLORS,
  ARBO_TEXT_COLORS,
  ArboBuildHelpers,
  ArboNode,
  ArboViewMode,
  buildArticlesArborescence,
  buildUsagesArborescence,
  buildZonesArborescence,
} from '../../../core/models/arborescence.model';
import { Disposition, TagVariant, Texte, Zone } from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-texte-arborescence',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './texte-arborescence.component.html',
})
export class TexteArborescenceComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);

  readonly texte = input.required<Texte>();
  readonly zones = input.required<Zone[]>();
  readonly dispositions = input.required<Disposition[]>();

  readonly viewMode = signal<ArboViewMode>('zones');
  readonly collapsed = signal<Set<string>>(new Set());
  readonly focusKey = signal<string | null>(null);
  readonly colWidth = signal<number>(250);

  readonly tooltipNode = signal<ArboNode | null>(null);
  readonly tooltipX = signal<number>(0);
  readonly tooltipY = signal<number>(0);

  @ViewChild('treeScroll') private treeScrollRef?: ElementRef<HTMLDivElement>;

  private clickTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly helpers = computed<ArboBuildHelpers>(() => ({
    zpfByCode: this.store.zpfByCode(),
    qualificatifsByCode: this.store.qualificatifsByCode(),
    dispositionPortees: (d) => this.store.dispositionPortees(d),
    dispositionPorteeSummary: (d) => this.store.dispositionPorteeSummary(d),
    unlistedAttributs: (d) => this.store.unlistedAttributs(d),
    exceptionParentTargetInfo: (exc, parent) =>
      this.store.exceptionParentTargetInfo(exc, parent),
    regimeVariant: (regime) => this.store.regimeVariant(regime),
    formatArticle: (art) => this.store.formatArticle(art),
    formatAlinea: (ali) => this.store.formatAlinea(ali),
    formatArticleAlinea: (d) => this.store.formatArticleAlinea(d),
  }));

  readonly fullRoots = computed<ArboNode[]>(() => {
    const t = this.texte();
    const z = this.zones();
    const d = this.dispositions();
    const h = this.helpers();
    const mode = this.viewMode();

    if (mode === 'articles') {
      return buildArticlesArborescence(t, z, d, h);
    }
    if (mode === 'usages') {
      return buildUsagesArborescence(t, z, d, h);
    }
    return buildZonesArborescence(t, z, d, h);
  });

  private readonly indexMaps = computed(() => {
    const nodeByKey = new Map<string, ArboNode>();
    const parentByKey = new Map<string, ArboNode>();
    const walk = (nodes: ArboNode[], parent?: ArboNode): void => {
      for (const n of nodes) {
        nodeByKey.set(n.key, n);
        if (parent) {
          parentByKey.set(n.key, parent);
        }
        if (n.children?.length) {
          walk(n.children, n);
        }
      }
    };
    walk(this.fullRoots());
    return { nodeByKey, parentByKey };
  });

  readonly focusNode = computed<ArboNode | null>(() => {
    const key = this.focusKey();
    if (!key) return null;
    return this.indexMaps().nodeByKey.get(key) ?? null;
  });

  readonly displayRoots = computed<ArboNode[]>(() => {
    const focused = this.focusNode();
    if (focused) {
      return [focused];
    }
    return this.fullRoots();
  });

  readonly hasAnyContent = computed<boolean>(
    () => this.zones().length > 0 || this.dispositions().length > 0,
  );

  constructor() {
    effect(() => {
      this.displayRoots();
      this.collapsed();
      requestAnimationFrame(() => this.recomputeColWidth());
    });
  }

  ngOnDestroy(): void {
    if (this.clickTimer !== null) {
      clearTimeout(this.clickTimer);
    }
  }

  switchView(mode: ArboViewMode): void {
    if (this.viewMode() === mode) return;
    this.viewMode.set(mode);
    this.collapsed.set(new Set());
    this.focusKey.set(null);
    this.tooltipNode.set(null);
  }

  getEntityColor(node: ArboNode): string {
    return ARBO_COLORS[node.entityType] || '#025359';
  }

  getTextColor(node: ArboNode): string {
    return ARBO_TEXT_COLORS[node.entityType] || '#ffffff';
  }

  getSpan(node: ArboNode): number {
    return node.span ?? 1;
  }

  getOffset(node: ArboNode): number {
    const focused = this.focusNode();
    if (focused && node.key === focused.key) {
      return 0;
    }
    const rawOffset = node.offset ?? 0;
    if (rawOffset <= 0) return 0;

    // Si on a zoomé directement sur une disposition qui n'a aucune exception,
    // on supprime la colonne vide intermédiaire pour afficher 2 colonnes pleines.
    const parent = this.indexMaps().parentByKey.get(node.key);
    if (focused && parent && parent.key === focused.key) {
      const hasSiblingException = (parent.children || []).some(
        (c) => c.entityType === 'exception',
      );
      if (!hasSiblingException) {
        return 0;
      }
    }
    return rawOffset;
  }

  regimePillClass(variant: TagVariant | undefined): string {
    return `arbo-regime-pill arbo-regime-pill--${variant || 'neutral'}`;
  }

  hasChildren(node: ArboNode): boolean {
    return Boolean(node.children && node.children.length > 0);
  }

  isCollapsed(node: ArboNode): boolean {
    return this.collapsed().has(node.key);
  }

  toggleCollapse(node: ArboNode, event: Event): void {
    event.stopPropagation();
    const next = new Set(this.collapsed());
    if (next.has(node.key)) {
      next.delete(node.key);
    } else {
      next.add(node.key);
    }
    this.collapsed.set(next);
  }

  collapseAll(): void {
    this.collapsed.set(new Set(this.displayRoots().map((r) => r.key)));
  }

  expandAll(): void {
    this.collapsed.set(new Set());
  }

  onCellClick(node: ArboNode): void {
    if (this.clickTimer !== null) {
      clearTimeout(this.clickTimer);
    }
    this.clickTimer = setTimeout(() => {
      this.clickTimer = null;
      this.handleSingleClick(node);
    }, 220);
  }

  onCellDblClick(node: ArboNode, event: Event): void {
    if (this.clickTimer !== null) {
      clearTimeout(this.clickTimer);
      this.clickTimer = null;
    }
    event.preventDefault();
    this.tooltipNode.set(null);
    this.openEntity(node);
  }

  private handleSingleClick(node: ArboNode): void {
    const currentFocus = this.focusNode();
    if (currentFocus && currentFocus.key === node.key) {
      this.zoomOut();
    } else if (this.hasChildren(node)) {
      this.setFocus(node);
    }
  }

  private setFocus(node: ArboNode | null): void {
    if (node && this.collapsed().has(node.key)) {
      const next = new Set(this.collapsed());
      next.delete(node.key);
      this.collapsed.set(next);
    }
    this.focusKey.set(node ? node.key : null);
  }

  zoomOut(): void {
    const current = this.focusNode();
    if (!current) return;
    const parent = this.indexMaps().parentByKey.get(current.key) ?? null;
    this.setFocus(parent);
  }

  resetFocus(): void {
    this.setFocus(null);
  }

  private openEntity(node: ArboNode): void {
    if (node.targetSection === 'zones' && node.targetId) {
      this.store.switchTexteSection('zones', node.targetId);
      return;
    }
    if (node.targetSection === 'dispositions') {
      this.store.switchTexteSection('dispositions', null, node.targetId ?? null);
      return;
    }
    if (node.entityType === 'zone_unassigned') {
      this.store.switchTexteSection('zones');
    }
  }

  @HostListener('window:resize')
  onResize(): void {
    requestAnimationFrame(() => this.recomputeColWidth());
  }

  private subtreeColumns(node: ArboNode): number {
    const span = this.getSpan(node) + this.getOffset(node);
    if (!node.children || node.children.length === 0 || this.isCollapsed(node)) {
      return span;
    }
    let maxChildCols = 0;
    for (const child of node.children) {
      const c = this.subtreeColumns(child);
      if (c > maxChildCols) maxChildCols = c;
    }
    return span + maxChildCols;
  }

  private recomputeColWidth(): void {
    const roots = this.displayRoots();
    if (!roots.length) return;
    const columns = Math.max(...roots.map((r) => this.subtreeColumns(r)));
    const avail = this.treeScrollRef?.nativeElement?.clientWidth ?? 0;
    if (avail > 0 && columns > 0) {
      const w = Math.floor((avail - 4) / columns);
      this.colWidth.set(Math.min(340, Math.max(185, w)));
    } else {
      this.colWidth.set(250);
    }
  }

  onCellEnter(node: ArboNode, event: MouseEvent): void {
    this.tooltipNode.set(node);
    this.updateTooltipPosition(event);
  }

  onCellMove(event: MouseEvent): void {
    this.updateTooltipPosition(event);
  }

  onCellLeave(): void {
    this.tooltipNode.set(null);
  }

  private updateTooltipPosition(event: MouseEvent): void {
    const maxW = 390;
    const maxH = 260;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const x =
      event.clientX + 14 + maxW > vw
        ? Math.max(12, event.clientX - maxW - 12)
        : event.clientX + 14;
    const y =
      event.clientY + 14 + maxH > vh
        ? Math.max(12, vh - maxH - 12)
        : event.clientY + 14;
    this.tooltipX.set(x);
    this.tooltipY.set(y);
  }
}

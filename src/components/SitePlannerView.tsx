/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useRef, useEffect, useState, useMemo, useCallback } from 'react';
import { Project, Yard, Asset, BinAsset, MarkerAsset, ZoneAsset, BinSpecModel, WireConnection, generateAssetId } from '../types';
import { getCableRecommendation } from '../utils/cableRecommendation';
import { BIN_DATABASE } from '../data/binDatabase';
import { Trash2, Copy, Compass, Plus, Settings, RefreshCw, ZoomIn, Info, MapPin, Search, Lock, Unlock, MousePointer2, Hand, MoveHorizontal, MoveVertical, Grid3x3, Magnet, Zap, Undo2, Redo2, AlignHorizontalJustifyStart, AlignHorizontalJustifyCenter, AlignHorizontalJustifyEnd, AlignVerticalJustifyStart, AlignVerticalJustifyEnd, ChevronDown } from 'lucide-react';

interface SitePlannerViewProps {
  project: Project;
  onUpdateProject: (updater: (prev: Project) => Project) => void;
  onSwitchTab: (tabId: 'dashboard' | 'planner' | 'estimator' | 'binSpecs' | 'aiSummary') => void;
  onSelectBinInEstimator: (binId: number) => void;
  selectedAssetId: number | null;
  onSelectAsset: (assetId: number | null) => void;
  onUndo: () => void;
  canUndo: boolean;
  onRedo: () => void;
  canRedo: boolean;
}

const GRID_SIZE = 5;
const VISUAL_GRID_MAJOR = 50;
const BASE_SCALE = 3.0;
const BIN_SIZES = [18, 24, 30, 36, 42, 48, 50];

// Edit Mode stays unlocked for this long once turned on, persisted across
// switching to another tab (e.g. Cable Lengths) and back - the component
// remounts on every tab switch, so without this the local unlock would
// reset to locked each time.
const EDIT_UNLOCK_STORAGE_KEY = 'grainlink_edit_unlock_until';
const EDIT_UNLOCK_DURATION_MS = 60 * 60 * 1000;

function readStoredEditUnlock(): boolean {
  const storedUntil = Number(localStorage.getItem(EDIT_UNLOCK_STORAGE_KEY));
  return Boolean(storedUntil) && storedUntil > Date.now();
}

function escapeRegExp(str: string) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Picks the next free "<prefix><n>" label by scanning the highest existing
// numeric suffix rather than counting current items, so a name freed up by
// deleting an asset is never handed out to a new one that collides with a
// name still in use elsewhere (e.g. after deleting GB2, a fresh bin should
// not also become GB2 if a later GB3 still exists).
function nextNumberedName(existingNames: string[], prefix: string): string {
  const pattern = new RegExp(`^${escapeRegExp(prefix)}(\\d+)$`);
  let max = 0;
  for (const name of existingNames) {
    const match = name.match(pattern);
    if (match) max = Math.max(max, parseInt(match[1], 10));
  }
  return `${prefix}${max + 1}`;
}

// A new bin defaults to its bare diameter (e.g. "36") rather than a plain
// sequential index, since diameter is what's actually useful to see at a
// glance on a site layout with many bins. Falls back to a "-2", "-3", ...
// suffix only if that exact diameter is already taken by another bin.
function nextDiameterBinName(existingNames: string[], diameterFt: number): string {
  const base = `${diameterFt}`;
  if (!existingNames.includes(base)) return base;
  let suffix = 2;
  while (existingNames.includes(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

// Finds the closest real bin spec for a given diameter so quick-add presets
// get plausible, diameter-appropriate eave/total heights and ring counts
// instead of a single fixed size applied to every diameter.
function findNearestBinSpec(diameterFt: number): BinSpecModel | undefined {
  const flatBottomModels = BIN_DATABASE.filter((m) => !m.isHopper && m.diameterFt > 0);
  if (flatBottomModels.length === 0) return undefined;
  return [...flatBottomModels].sort(
    (a, b) => Math.abs(a.diameterFt - diameterFt) - Math.abs(b.diameterFt - diameterFt)
  )[0];
}

/**
 * Computes the quadratic-curve control point and resulting curve midpoint
 * for a wire between two endpoints. If the wire has a user-set bend point
 * (wire.bendX/bendY), the control point is derived so the curve passes
 * exactly through that point - the endpoints stay put, and the curve bends
 * through wherever the person dragged the midpoint. Otherwise falls back to
 * the automatic perpendicular offset used to avoid overlapping bins.
 */
function getWireCurve(x1: number, y1: number, x2: number, y2: number, wire: WireConnection) {
  const midX = (x1 + x2) / 2;
  const midY = (y1 + y2) / 2;

  let ctrlX: number;
  let ctrlY: number;

  if (wire.bendX !== undefined && wire.bendY !== undefined) {
    // Reverse the quadratic-bezier midpoint formula (P0 + 2*P1 + P2) / 4
    // so the curve's t=0.5 point lands exactly on the dragged bend point.
    ctrlX = 2 * wire.bendX - midX;
    ctrlY = 2 * wire.bendY - midY;
  } else {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.sqrt(dx * dx + dy * dy);
    const offset = Math.max(30, len * 0.25);
    const px = -dy / (len || 1);
    const py = dx / (len || 1);
    ctrlX = midX + px * offset;
    ctrlY = midY + py * offset;
  }

  const curveMidX = 0.25 * x1 + 0.5 * ctrlX + 0.25 * x2;
  const curveMidY = 0.25 * y1 + 0.5 * ctrlY + 0.25 * y2;

  return { ctrlX, ctrlY, curveMidX, curveMidY };
}

export const SitePlannerView: React.FC<SitePlannerViewProps> = ({
  project,
  onUpdateProject,
  onSwitchTab,
  onSelectBinInEstimator,
  selectedAssetId,
  onSelectAsset,
  onUndo,
  canUndo,
  onRedo,
  canRedo,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Canvas size state
  const [dimensions, setDimensions] = useState({ width: 600, height: 600 });

  // Edit Mode gate: off by default so the layout can't be changed by
  // accident (a stray drag, an arrow-key nudge, a misclick on Delete).
  // Selecting an asset to inspect its properties and panning/zooming still
  // work in view-only mode; every mutating action is gated on this.
  // Unlocking persists for EDIT_UNLOCK_DURATION_MS (see above) so switching
  // to another tab and back doesn't re-lock it immediately.
  const [editMode, setEditModeState] = useState<boolean>(readStoredEditUnlock);
  const setEditMode = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    setEditModeState((prev) => {
      const next = typeof value === 'function' ? (value as (p: boolean) => boolean)(prev) : value;
      if (next) {
        localStorage.setItem(EDIT_UNLOCK_STORAGE_KEY, String(Date.now() + EDIT_UNLOCK_DURATION_MS));
      } else {
        localStorage.removeItem(EDIT_UNLOCK_STORAGE_KEY);
      }
      return next;
    });
  }, []);
  // Auto re-lock once the unlock window expires while this view stays mounted.
  useEffect(() => {
    if (!editMode) return;
    const storedUntil = Number(localStorage.getItem(EDIT_UNLOCK_STORAGE_KEY));
    const remaining = storedUntil - Date.now();
    if (remaining <= 0) {
      setEditModeState(false);
      return;
    }
    const timer = setTimeout(() => {
      setEditModeState(false);
      localStorage.removeItem(EDIT_UNLOCK_STORAGE_KEY);
    }, remaining);
    return () => clearTimeout(timer);
  }, [editMode]);
  // Shared className for any UI region that mutates the layout — dimmed and
  // inert while Edit Mode is off.
  const editLockedClass = !editMode ? 'opacity-60 pointer-events-none select-none' : '';

  // Navigation view state (zoom/pan)
  const [view, setView] = useState({ x: 0, y: 0, scale: 1.0 });

  // Snap to Grid toggling state
  const [snapToGrid, setSnapToGrid] = useState<boolean>(true);

  // Snap to Object toggling state
  const [snapToObject, setSnapToObject] = useState<boolean>(true);

  // Hovered bin state for tooltip info
  const [hoveredBin, setHoveredBin] = useState<Asset | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);

  // State for creating wire connections
  const [wiringState, setWiringState] = useState<{
    active: boolean;
    fromAssetId: number | null;
    toAssetId: number | null;
    showLabelInput?: boolean;
    tempLabel?: string;
  } | null>(null);

  const [mouseWorldPos, setMouseWorldPos] = useState<{ x: number; y: number } | null>(null);
  const [hoveredWireId, setHoveredWireId] = useState<number | null>(null);
  const [wireThickness, setWireThickness] = useState<number>(2.5);
  const [showWireSettings, setShowWireSettings] = useState<boolean>(false);

  // Multi-selection states
  const [selectionMode, setSelectionMode] = useState<'select' | 'pan'>('pan');
  const [selectedAssetIds, setSelectedAssetIds] = useState<number[]>([]);

  // "Add to Yard" (Markers & Zones / Add Bin Unit) collapses automatically
  // whenever something gets selected, so the sidebar leads with that
  // asset's properties instead of burying them below a wall of add-new
  // controls. Left as a manual toggle rather than fully derived state so a
  // person can still reopen it while something stays selected.
  const [isAddPanelExpanded, setIsAddPanelExpanded] = useState(true);
  useEffect(() => {
    setIsAddPanelExpanded(selectedAssetId === null);
  }, [selectedAssetId]);
  const [selectionBox, setSelectionBox] = useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);

  // Dragging / Interaction state
  const dragInfoRef = useRef<{
    active: boolean;
    offset: { x: number; y: number };
    startWorldPos?: { x: number; y: number };
    startPositions?: { id: number; x: number; y: number }[];
  }>({ active: false, offset: { x: 0, y: 0 } });

  const panInfoRef = useRef<{
    active: boolean;
    start: { x: number; y: number };
  }>({ active: false, start: { x: 0, y: 0 } });

  const resizeInfoRef = useRef<{
    active: boolean;
    anchorX?: number;
    anchorY?: number;
  }>({ active: false });

  // Tracks a potential drag on a wire's midpoint handle. A plain click
  // (no meaningful movement) still deletes the wire, as before; dragging
  // it instead bends the wire through that point while keeping both
  // endpoints snapped to their assets.
  const wireBendInfoRef = useRef<{
    active: boolean;
    wireId: number | null;
    startScreenX: number;
    startScreenY: number;
    hasMoved: boolean;
  }>({ active: false, wireId: null, startScreenX: 0, startScreenY: 0, hasMoved: false });

  // Any in-progress interaction (drag, resize, wire-bend, an open wiring
  // session) is invalid the moment Edit Mode is turned off — clear it so
  // nothing gets stuck mid-gesture.
  useEffect(() => {
    if (editMode) return;
    dragInfoRef.current.active = false;
    resizeInfoRef.current.active = false;
    wireBendInfoRef.current = { active: false, wireId: null, startScreenX: 0, startScreenY: 0, hasMoved: false };
    setWiringState(null);
    setSelectionBox(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode]);

  const activeYard = useMemo(() => {
    return project.yards.find((y) => y.id === project.activeYardId) || project.yards[0];
  }, [project.yards, project.activeYardId]);

  const selectedAsset = useMemo(() => {
    if (!activeYard || selectedAssetId === null) return null;
    return activeYard.bins.find((b) => b.id === selectedAssetId) || null;
  }, [activeYard, selectedAssetId]);

  // Model search / autocompletion states
  const [addBinSearchText, setAddBinSearchText] = useState<string>('');
  const [isAddBinSuggestionsOpen, setIsAddBinSuggestionsOpen] = useState<boolean>(false);
  const [propModelSearchText, setPropModelSearchText] = useState<string>('');
  const [isPropModelSuggestionsOpen, setIsPropModelSuggestionsOpen] = useState<boolean>(false);

  // Sync property panel model search text when selected asset changes
  useEffect(() => {
    if (selectedAsset && selectedAsset.type === 'bin') {
      setPropModelSearchText((selectedAsset as BinAsset).modelNumber || '');
    } else {
      setPropModelSearchText('');
    }
    setIsPropModelSuggestionsOpen(false);
  }, [selectedAssetId]);

  // Model suggestion calculator
  const getModelSuggestions = useCallback((query: string, limit: number = 8, preferredMfg?: string) => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const cleanQ = q.replace(/[^a-z0-9]/g, '');
    const pMfg = (preferredMfg || '').trim().toLowerCase();

    const matches: { model: BinSpecModel; score: number }[] = [];

    for (const m of BIN_DATABASE) {
      const modLower = m.modelNumber.toLowerCase();
      const fullLower = m.fullName.toLowerCase();
      const mfgLower = m.manufacturer.toLowerCase();
      const mfgModLower = `${m.manufacturer} ${m.modelNumber}`.toLowerCase();
      const cleanMod = modLower.replace(/[^a-z0-9]/g, '');

      let score = 0;
      if (modLower === q || fullLower === q || mfgModLower === q) {
        score = 100;
      } else if (modLower.startsWith(q)) {
        score = 85;
      } else if (mfgModLower.startsWith(q) || fullLower.startsWith(q)) {
        score = 75;
      } else if (cleanQ.length >= 2 && cleanMod.startsWith(cleanQ)) {
        score = 65;
      } else if (modLower.includes(q)) {
        score = 50;
      } else if (mfgModLower.includes(q) || fullLower.includes(q)) {
        score = 40;
      } else if (cleanQ.length >= 2 && cleanMod.includes(cleanQ)) {
        score = 30;
      }

      if (score > 0) {
        if (pMfg && (mfgLower === pMfg || mfgLower.includes(pMfg) || pMfg.includes(mfgLower))) {
          score += 50;
        }
        matches.push({ model: m, score });
      }
    }

    matches.sort((a, b) => b.score - a.score || a.model.diameterFt - b.model.diameterFt);

    const uniqueMap = new Map<string, BinSpecModel>();
    for (const item of matches) {
      const key = `${item.model.manufacturer}-${item.model.modelNumber}`;
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, item.model);
      }
      if (uniqueMap.size >= limit) break;
    }

    return Array.from(uniqueMap.values());
  }, []);

  const addBinSuggestions = useMemo(() => {
    return getModelSuggestions(addBinSearchText, 8);
  }, [addBinSearchText, getModelSuggestions]);

  const propModelSuggestions = useMemo(() => {
    const mfg = selectedAsset && selectedAsset.type === 'bin' ? (selectedAsset as BinAsset).manufacturer : '';
    return getModelSuggestions(propModelSearchText, 8, mfg);
  }, [propModelSearchText, selectedAsset, getModelSuggestions]);

  // Synchronize with external selectedAssetId
  useEffect(() => {
    if (selectedAssetId === null) {
      if (selectedAssetIds.length <= 1) {
        setSelectedAssetIds([]);
      }
    } else {
      if (!selectedAssetIds.includes(selectedAssetId)) {
        setSelectedAssetIds([selectedAssetId]);
      }
    }
  }, [selectedAssetId]);

  // Helper helper function to change selected IDs
  const handleSetSelectedAssetIds = (ids: number[]) => {
    setSelectedAssetIds(ids);
    if (ids.length === 1) {
      onSelectAsset(ids[0]);
    } else if (ids.length > 1) {
      // Keep selectedAssetId as the last one so the properties panel still functions for it
      onSelectAsset(ids[ids.length - 1]);
    } else {
      onSelectAsset(null);
    }
  };

  // Track resizing of container
  useEffect(() => {
    if (!containerRef.current) return;
    const observer = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) return;
      const { width, height } = entries[0].contentRect;
      setDimensions({ width, height });
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);

  // Auto-fit the view to the bins once, the first time we have real
  // (non-placeholder) dimensions for the canvas - equivalent to pressing
  // "Reset View" automatically when entering the Site Planner, so the
  // person isn't dropped into an empty or off-center view.
  const hasAutoFitRef = useRef(false);
  useEffect(() => {
    if (hasAutoFitRef.current) return;
    if (dimensions.width <= 0 || dimensions.height <= 0) return;
    hasAutoFitRef.current = true;
    resetView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dimensions]);

  // Helper coordinate conversion
  const screenToWorld = (sx: number, sy: number) => {
    return {
      x: (sx - view.x) / view.scale,
      y: (sy - view.y) / view.scale,
    };
  };

  // Keyboard Shortcuts defined below after event handlers

  // Canvas Drawing loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Clear and draw background
    ctx.clearRect(0, 0, dimensions.width, dimensions.height);
    ctx.fillStyle = '#F7F6F2';
    ctx.fillRect(0, 0, dimensions.width, dimensions.height);

    if (!activeYard) return;

    ctx.save();
    ctx.translate(view.x, view.y);
    ctx.scale(view.scale, view.scale);

    const left = -view.x / view.scale;
    const top = -view.y / view.scale;
    const right = left + dimensions.width / view.scale;
    const bottom = top + dimensions.height / view.scale;

    // Draw Grid Lines
    ctx.strokeStyle = '#D2CDBE';
    ctx.lineWidth = 1 / view.scale;
    for (let x = Math.floor(left / VISUAL_GRID_MAJOR) * VISUAL_GRID_MAJOR; x < right; x += VISUAL_GRID_MAJOR) {
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    for (let y = Math.floor(top / VISUAL_GRID_MAJOR) * VISUAL_GRID_MAJOR; y < bottom; y += VISUAL_GRID_MAJOR) {
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
    }

    // Draw Snap Alignment Lines
    if (snapToObject && dragInfoRef.current.active && selectedAssetId !== null && selectedAsset) {
      activeYard.bins.forEach((b) => {
        if (b.id === selectedAssetId) return;

        // Check X alignment (with safe tolerance for floating point comparisons)
        if (Math.abs(selectedAsset.x - b.x) < 0.1) {
          ctx.beginPath();
          ctx.moveTo(b.x, top);
          ctx.lineTo(b.x, bottom);
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)'; // Amber/Gold guidelines matching the yard styling
          ctx.lineWidth = 1.5 / view.scale;
          ctx.setLineDash([6, 4]);
          ctx.stroke();
          ctx.setLineDash([]);

          // Draw helper circle indicator around aligned target object to emphasize connection
          const isZone = b.type === 'zone';
          const defaultDia = (b.type === 'junction-box' || b.type === 'fan-control') ? 6 : 5;
          const dia = parseFloat((b as any).diameter) || defaultDia;
          const radius = isZone ? 0 : (dia / 2) * BASE_SCALE;
          if (!isZone) {
            ctx.beginPath();
            ctx.arc(b.x, b.y, radius + 5 / view.scale, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.6)';
            ctx.lineWidth = 1 / view.scale;
            ctx.stroke();
          }
        }

        // Check Y alignment (with safe tolerance for floating point comparisons)
        if (Math.abs(selectedAsset.y - b.y) < 0.1) {
          ctx.beginPath();
          ctx.moveTo(left, b.y);
          ctx.lineTo(right, b.y);
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)'; // Amber/Gold guidelines matching the yard styling
          ctx.lineWidth = 1.5 / view.scale;
          ctx.setLineDash([6, 4]);
          ctx.stroke();
          ctx.setLineDash([]);

          // Draw helper circle indicator around aligned target object to emphasize connection
          const isZone = b.type === 'zone';
          const defaultDia = (b.type === 'junction-box' || b.type === 'fan-control') ? 6 : 5;
          const dia = parseFloat((b as any).diameter) || defaultDia;
          const radius = isZone ? 0 : (dia / 2) * BASE_SCALE;
          if (!isZone) {
            ctx.beginPath();
            ctx.arc(b.x, b.y, radius + 5 / view.scale, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.6)';
            ctx.lineWidth = 1 / view.scale;
            ctx.stroke();
          }
        }
      });
    }

    // Draw Zones first (below bins)
    activeYard.bins
      .filter((b) => b.type === 'zone')
      .forEach((bin) => {
        const zoneBin = bin as ZoneAsset;
        const isSelected = selectedAssetIds.includes(zoneBin.id) || selectedAssetId === zoneBin.id;
        const w = (parseFloat(zoneBin.width) || 20) * BASE_SCALE;
        const h = (parseFloat(zoneBin.height) || 20) * BASE_SCALE;

        ctx.beginPath();
        ctx.rect(zoneBin.x - w / 2, zoneBin.y - h / 2, w, h);
        ctx.strokeStyle = isSelected ? '#7A4E10' : '#B8842E';
        ctx.lineWidth = (isSelected ? 4 : 2.5) / view.scale;
        ctx.setLineDash([6, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Resize handles
        if (isSelected) {
          const hx = zoneBin.x + w / 2;
          const hy = zoneBin.y + h / 2;
          const handleSize = 8 / view.scale;
          ctx.fillStyle = '#7A4E10';
          ctx.fillRect(hx - handleSize / 2, hy - handleSize / 2, handleSize, handleSize);
          ctx.strokeStyle = '#2B2A25';
          ctx.lineWidth = 1 / view.scale;
          ctx.strokeRect(hx - handleSize / 2, hy - handleSize / 2, handleSize, handleSize);
        }

        if (zoneBin.name) {
          ctx.font = `bold ${Math.max(12 / view.scale, 10)}px Inter`;
          ctx.fillStyle = isSelected ? '#7A4E10' : '#B8842E';
          ctx.textAlign = 'left';
          ctx.fillText(zoneBin.name, zoneBin.x - w / 2 + 4, zoneBin.y - h / 2 + 14);
        }
      });

    // Draw Bins & Markers
    activeYard.bins
      .filter((b) => b.type !== 'zone')
      .forEach((bin) => {
        const isSelected = selectedAssetIds.includes(bin.id) || selectedAssetId === bin.id;
        const defaultDia = (bin.type === 'junction-box' || bin.type === 'fan-control') ? 6 : 5;
        const dia = parseFloat((bin as any).diameter) || defaultDia;
        const radius = (dia / 2) * BASE_SCALE;

        if (bin.type === 'chester-x' || bin.type === 'chester-x1' || bin.type === 'junction-box' || bin.type === 'fan-control') {
          ctx.beginPath();
          ctx.moveTo(bin.x - radius, bin.y - radius);
          ctx.lineTo(bin.x + radius, bin.y + radius);
          ctx.moveTo(bin.x + radius, bin.y - radius);
          ctx.lineTo(bin.x - radius, bin.y + radius);

          ctx.strokeStyle = 
            bin.type === 'chester-x' 
              ? '#ef4444' 
              : bin.type === 'chester-x1' 
              ? '#3b82f6' 
              : bin.type === 'junction-box'
              ? '#10b981'
              : '#a855f7'; // Purple/Violet for Fan Control
          ctx.lineWidth = (isSelected ? 10 : 6) / view.scale;
          ctx.stroke();

          if (isSelected) {
            ctx.beginPath();
            ctx.arc(bin.x, bin.y, radius * 1.5, 0, Math.PI * 2);
            ctx.strokeStyle = '#7A4E10';
            ctx.lineWidth = 1.5 / view.scale;
            ctx.setLineDash([4, 4]);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        } else {
          // Standard Bin
          ctx.beginPath();
          ctx.arc(bin.x, bin.y, radius, 0, Math.PI * 2);
          ctx.fillStyle = isSelected ? '#7A4E10' : '#2B2A25';
          ctx.fill();
          ctx.strokeStyle = isSelected ? '#B8842E' : '#D9B872';
          ctx.lineWidth = (isSelected ? 4 : 2) / view.scale;
          ctx.stroke();

          // Small dots marking the recommended cable positions for this
          // bin's diameter (same center/radius pattern shown in the
          // Dashboard's Recommended Cable Arrangement guide), so the
          // layout hints at cable count/placement at a glance. Skipped
          // entirely for a bin marked as having no cables.
          const cableRec = (bin as BinAsset).hasCables === false
            ? { center: 0, radius: 0 }
            : getCableRecommendation((bin as BinAsset).diameter);
          const dotRadius = Math.max(1.5 / view.scale, radius * 0.045);
          ctx.fillStyle = isSelected ? '#F3E6D1' : '#D9B872';
          if (cableRec.center > 0) {
            ctx.beginPath();
            ctx.arc(bin.x, bin.y, dotRadius, 0, Math.PI * 2);
            ctx.fill();
          }
          if (cableRec.radius > 0) {
            const ringRadius = radius * 0.6;
            // 3-cable pattern starts pointing up to match the Dashboard
            // guide's icon; 4-cable pattern is simply evenly spaced.
            const angleOffset = cableRec.radius === 3 ? -Math.PI / 2 : 0;
            for (let i = 0; i < cableRec.radius; i++) {
              const angle = angleOffset + (i * 2 * Math.PI) / cableRec.radius;
              const px = bin.x + ringRadius * Math.cos(angle);
              const py = bin.y + ringRadius * Math.sin(angle);
              ctx.beginPath();
              ctx.arc(px, py, dotRadius, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }

        if (bin.name && bin.type !== 'chester-x' && bin.type !== 'chester-x1' && bin.type !== 'junction-box' && bin.type !== 'fan-control') {
          ctx.font = `bold ${Math.max(12 / view.scale, 8)}px Inter`;
          ctx.fillStyle = isSelected ? '#F3E6D1' : '#ffffff';
          ctx.textAlign = 'center';
          ctx.fillText(bin.name, bin.x, bin.y + 4 / view.scale);
        }
      });

    // Draw Wire Connections
    const wires = activeYard.wires || [];
    wires.forEach((wire) => {
      const fromAsset = activeYard.bins.find((b) => b.id === wire.fromId);
      const toAsset = activeYard.bins.find((b) => b.id === wire.toId);
      if (!fromAsset || !toAsset) return;

      const x1 = fromAsset.x;
      const y1 = fromAsset.y;
      const x2 = toAsset.x;
      const y2 = toAsset.y;

      // Control point for the wire's curve - passes through the user's
      // dragged bend point if one is set, otherwise an automatic offset
      // to bypass overlapping bins/markers.
      const { ctrlX, ctrlY, curveMidX, curveMidY } = getWireCurve(x1, y1, x2, y2, wire);

      // Determine wire color: Cat5 = Blue, Female Link = Rose
      const wireColor = wire.type === 'cat5' ? '#3b82f6' : '#f43f5e';

      // Draw dashed wire curve
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(ctrlX, ctrlY, x2, y2);
      ctx.strokeStyle = wireColor;
      ctx.lineWidth = wireThickness / view.scale;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Draw small interactive delete/drag handle at the midpoint of the wire curve

      ctx.save();
      const isHovered = hoveredWireId === wire.id;
      const btnRadius = 7 / view.scale;

      ctx.beginPath();
      ctx.arc(curveMidX, curveMidY, btnRadius, 0, Math.PI * 2);
      ctx.fillStyle = isHovered ? '#ef4444' : '#2B2A25';
      ctx.strokeStyle = isHovered ? '#ffffff' : wireColor;
      ctx.lineWidth = 1.5 / view.scale;
      ctx.fill();
      ctx.stroke();

      // Draw standard "x" cross inside
      ctx.beginPath();
      const xSize = 2.5 / view.scale;
      ctx.moveTo(curveMidX - xSize, curveMidY - xSize);
      ctx.lineTo(curveMidX + xSize, curveMidY + xSize);
      ctx.moveTo(curveMidX + xSize, curveMidY - xSize);
      ctx.lineTo(curveMidX - xSize, curveMidY + xSize);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5 / view.scale;
      ctx.stroke();
      ctx.restore();
    });

    // Draw active wiring preview line
    if (wiringState?.active && wiringState.fromAssetId !== null && mouseWorldPos) {
      const fromAsset = activeYard.bins.find((b) => b.id === wiringState.fromAssetId);
      if (fromAsset) {
        const x1 = fromAsset.x;
        const y1 = fromAsset.y;
        const x2 = mouseWorldPos.x;
        const y2 = mouseWorldPos.y;

        const midX = (x1 + x2) / 2;
        const midY = (y1 + y2) / 2;

        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.sqrt(dx * dx + dy * dy);
        const offset = Math.max(30, len * 0.25);
        const px = -dy / (len || 1);
        const py = dx / (len || 1);

        const ctrlX = midX + px * offset;
        const ctrlY = midY + py * offset;

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(ctrlX, ctrlY, x2, y2);
        ctx.strokeStyle = '#d8b4fe'; // bright purple for preview
        ctx.lineWidth = 2 / view.scale;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Draw helper circle indicator on start asset
        ctx.beginPath();
        ctx.arc(fromAsset.x, fromAsset.y, 8 / view.scale, 0, Math.PI * 2);
        ctx.strokeStyle = '#d8b4fe';
        ctx.lineWidth = 1.5 / view.scale;
        ctx.stroke();
      }
    }

    // Draw selection box
    if (selectionBox) {
      const x1 = selectionBox.startX;
      const y1 = selectionBox.startY;
      const x2 = selectionBox.currentX;
      const y2 = selectionBox.currentY;

      ctx.save();
      ctx.fillStyle = 'rgba(184, 132, 46, 0.15)'; // Gold translucent background
      ctx.strokeStyle = '#B8842E'; // Gold border
      ctx.lineWidth = 1.5 / view.scale;
      ctx.beginPath();
      ctx.rect(x1, y1, x2 - x1, y2 - y1);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();

    // Draw Compass
    drawCompass(ctx, dimensions.width - 60, 60);
  }, [dimensions, view, activeYard, selectedAssetId, selectedAssetIds, selectionBox, wireThickness, hoveredWireId, wiringState, mouseWorldPos, snapToObject]);

  const drawCompass = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = '#B8842E';
    ctx.fillStyle = '#B8842E';
    ctx.beginPath();
    ctx.arc(0, 0, 18, 0, Math.PI * 2);
    ctx.setLineDash([2, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(0, 11);
    ctx.lineTo(0, -11);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-4, 0);
    ctx.lineTo(0, -13);
    ctx.lineTo(4, 0);
    ctx.fill();
    ctx.font = 'bold 9px Inter';
    ctx.textAlign = 'center';
    ctx.fillText('N', 0, -17);
    ctx.restore();
  };

  // Model spec lookup and adaptation logic
  const matchedModel = useMemo(() => {
    if (!selectedAsset || selectedAsset.type !== 'bin') return null;
    const bin = selectedAsset as BinAsset;
    if (!bin.modelNumber) return null;
    const qModel = bin.modelNumber.trim().toLowerCase();
    const qMfg = (bin.manufacturer || '').trim().toLowerCase();

    // 1. If manufacturer is present on bin, prioritize exact manufacturer + model match
    if (qMfg) {
      let found = BIN_DATABASE.find(
        (m) => m.manufacturer.toLowerCase() === qMfg && m.modelNumber.toLowerCase() === qModel
      );
      if (found) return found;

      found = BIN_DATABASE.find(
        (m) =>
          (m.manufacturer.toLowerCase().includes(qMfg) || qMfg.includes(m.manufacturer.toLowerCase())) &&
          m.modelNumber.toLowerCase() === qModel
      );
      if (found) return found;
    }

    // 2. Match on fullName or manufacturer + model
    let found = BIN_DATABASE.find((m) => m.fullName.toLowerCase() === qModel);
    if (found) return found;

    found = BIN_DATABASE.find((m) => `${m.manufacturer} ${m.modelNumber}`.toLowerCase() === qModel);
    if (found) return found;

    // 3. Fallback to model number match
    found = BIN_DATABASE.find((m) => m.modelNumber.toLowerCase() === qModel);
    if (found) return found;

    if (qModel.length >= 2) {
      const cleanQ = qModel.replace(/[^a-z0-9]/g, '');
      if (qMfg) {
        found = BIN_DATABASE.find(
          (m) =>
            m.manufacturer.toLowerCase() === qMfg &&
            m.modelNumber.toLowerCase().replace(/[^a-z0-9]/g, '') === cleanQ
        );
        if (found) return found;
      }
      found = BIN_DATABASE.find((m) => m.modelNumber.toLowerCase().replace(/[^a-z0-9]/g, '') === cleanQ);
    }

    return found || null;
  }, [selectedAsset]);

  const handleApplyModelFromSpec = (match: BinSpecModel) => {
    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) => {
        if (y.id !== prev.activeYardId) return y;
        return {
          ...y,
          bins: y.bins.map((b) => {
            if (b.id !== selectedAssetId || b.type !== 'bin') return b;

            const updatedBin: BinAsset = {
              ...b,
              modelNumber: match.modelNumber,
              manufacturer: match.manufacturer,
              diameter: match.diameterFt.toString(),
              eaveHeight: match.eaveHeightFt.toString(),
              totalHeight: match.totalHeightFt.toString(),
              rings: match.rings.toString(),
              isHopper: match.isHopper,
              hopperConeHeight: match.hopperConeHeightFt
                ? match.hopperConeHeightFt.toString()
                : match.isHopper
                ? '8'
                : '',
              capacityBushels: match.capacityBushels,
            };

            try {
              const savedVerified = localStorage.getItem('grainlink_verified_cables');
              const verifiedMap = savedVerified ? JSON.parse(savedVerified) : {};
              const verified = verifiedMap[String(match.id)];

              if (verified && (verified.centerCable || verified.radiusCable)) {
                updatedBin.centerCable = verified.centerCable;
                updatedBin.radiusCable = verified.radiusCable;
              } else if (match.verifiedCenterCableFt || match.verifiedRadiusCableFt) {
                updatedBin.centerCable = match.verifiedCenterCableFt || '';
                updatedBin.radiusCable = match.verifiedRadiusCableFt || '';
              } else {
                const rec = getCableRecommendation(match.diameterFt.toString());
                updatedBin.centerCable = (rec.center > 0 ? Math.round(match.totalHeightFt + 3) : 0).toString();
                updatedBin.radiusCable = (rec.radius > 0 ? Math.round(match.totalHeightFt + 1) : 0).toString();
              }
            } catch (e) {
              console.error(e);
            }

            return updatedBin;
          }),
        };
      }),
    }));
  };

  const handleApplyModelNumber = (modelNumInput: string) => {
    const trimmed = modelNumInput.trim();
    if (!trimmed) {
      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) => {
          if (y.id !== prev.activeYardId) return y;
          return {
            ...y,
            bins: y.bins.map((b) => (b.id === selectedAssetId && b.type === 'bin' ? { ...b, modelNumber: '' } : b)),
          };
        }),
      }));
      return;
    }

    const bin = selectedAsset && selectedAsset.type === 'bin' ? (selectedAsset as BinAsset) : null;
    const currentMfg = (bin?.manufacturer || '').trim().toLowerCase();
    const cleanInput = trimmed.toLowerCase();

    let match: BinSpecModel | null = null;

    // 1. Check if input contains full name or brand + model
    match = BIN_DATABASE.find((m) => m.fullName.toLowerCase() === cleanInput) || null;
    if (!match) {
      match = BIN_DATABASE.find((m) => `${m.manufacturer} ${m.modelNumber}`.toLowerCase() === cleanInput) || null;
    }

    // 2. If current bin has manufacturer, prioritize matching that manufacturer
    if (!match && currentMfg) {
      match =
        BIN_DATABASE.find(
          (m) => m.manufacturer.toLowerCase() === currentMfg && m.modelNumber.toLowerCase() === cleanInput
        ) || null;

      if (!match) {
        match =
          BIN_DATABASE.find(
            (m) =>
              (m.manufacturer.toLowerCase().includes(currentMfg) || currentMfg.includes(m.manufacturer.toLowerCase())) &&
              m.modelNumber.toLowerCase() === cleanInput
          ) || null;
      }
    }

    // 3. Fallback to modelNumber match
    if (!match) {
      match = BIN_DATABASE.find((m) => m.modelNumber.toLowerCase() === cleanInput) || null;
    }

    // 4. Fallback to cleaned alphanumeric match
    if (!match && cleanInput.length >= 2) {
      const cleanQ = cleanInput.replace(/[^a-z0-9]/g, '');
      if (currentMfg) {
        match =
          BIN_DATABASE.find(
            (m) =>
              m.manufacturer.toLowerCase() === currentMfg &&
              m.modelNumber.toLowerCase().replace(/[^a-z0-9]/g, '') === cleanQ
          ) || null;
      }
      if (!match) {
        match =
          BIN_DATABASE.find((m) => m.modelNumber.toLowerCase().replace(/[^a-z0-9]/g, '') === cleanQ) || null;
      }
    }

    if (match) {
      handleApplyModelFromSpec(match);
    } else {
      // Just update modelNumber string without changing dimensions or manufacturer
      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) => {
          if (y.id !== prev.activeYardId) return y;
          return {
            ...y,
            bins: y.bins.map((b) => (b.id === selectedAssetId && b.type === 'bin' ? { ...b, modelNumber: trimmed } : b)),
          };
        }),
      }));
    }
  };

  const handleAddBinFromModel = (model: BinSpecModel) => {
    if (!activeYard || !editMode) return;

    const worldCenter = screenToWorld(dimensions.width / 2, dimensions.height / 2);
    const binName = nextDiameterBinName(
      activeYard.bins.filter((b) => b.type === 'bin').map((b) => b.name),
      model.diameterFt
    );

    let centerCable = '';
    let radiusCable = '';
    try {
      const savedVerified = localStorage.getItem('grainlink_verified_cables');
      const verifiedMap = savedVerified ? JSON.parse(savedVerified) : {};
      const verified = verifiedMap[String(model.id)];

      if (verified && (verified.centerCable || verified.radiusCable)) {
        centerCable = verified.centerCable;
        radiusCable = verified.radiusCable;
      } else if (model.verifiedCenterCableFt || model.verifiedRadiusCableFt) {
        centerCable = model.verifiedCenterCableFt || '';
        radiusCable = model.verifiedRadiusCableFt || '';
      } else {
        const rec = getCableRecommendation(model.diameterFt.toString());
        centerCable = (rec.center > 0 ? Math.round(model.totalHeightFt + 3) : 0).toString();
        radiusCable = (rec.radius > 0 ? Math.round(model.totalHeightFt + 1) : 0).toString();
      }
    } catch (e) {
      console.error(e);
    }

    const newBin: BinAsset = {
      id: generateAssetId(),
      type: 'bin',
      name: binName,
      manufacturer: model.manufacturer,
      modelNumber: model.modelNumber,
      diameter: model.diameterFt.toString(),
      rings: model.rings.toString(),
      eaveHeight: model.eaveHeightFt.toString(),
      totalHeight: model.totalHeightFt.toString(),
      floorThick: '1.5',
      isHopper: model.isHopper,
      hopperConeHeight: model.hopperConeHeightFt ? model.hopperConeHeightFt.toString() : model.isHopper ? '8' : '',
      capacityBushels: model.capacityBushels,
      hasCables: activeYard.defaultHasCables !== false,
      centerCable,
      radiusCable,
      notes: '',
      measurements: [],
      x: snapToGrid ? Math.round(worldCenter.x / GRID_SIZE) * GRID_SIZE : worldCenter.x,
      y: snapToGrid ? Math.round(worldCenter.y / GRID_SIZE) * GRID_SIZE : worldCenter.y,
    };

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId ? { ...y, bins: [...y.bins, newBin] } : y
      ),
    }));
    onSelectAsset(newBin.id);
  };

  // Add Asset Presets
  const handleAddBin = (diameter: number) => {
    if (!activeYard || !editMode) return;

    const worldCenter = screenToWorld(dimensions.width / 2, dimensions.height / 2);
    const binName = nextDiameterBinName(
      activeYard.bins.filter((b) => b.type === 'bin').map((b) => b.name),
      diameter
    );

    // Base quick-add defaults on the closest real bin spec for this
    // diameter so an 18' preset isn't given the same 32'/42' geometry as a
    // 50' preset.
    const nearestSpec = findNearestBinSpec(diameter);
    const rings = nearestSpec ? nearestSpec.rings : Math.max(4, Math.round(diameter / 5));
    const eaveHeight = nearestSpec ? Math.round(nearestSpec.eaveHeightFt) : Math.round(diameter * 0.65 + 8);
    const totalHeight = nearestSpec ? Math.round(nearestSpec.totalHeightFt) : eaveHeight + Math.round(diameter * 0.28);

    const newBin: BinAsset = {
      id: generateAssetId(),
      type: 'bin',
      name: binName,
      diameter: diameter.toString(),
      rings: rings.toString(),
      eaveHeight: eaveHeight.toString(),
      totalHeight: totalHeight.toString(),
      floorThick: '1.5',
      isHopper: false,
      hasCables: activeYard.defaultHasCables !== false,
      notes: '',
      measurements: [],
      x: snapToGrid ? Math.round(worldCenter.x / GRID_SIZE) * GRID_SIZE : worldCenter.x,
      y: snapToGrid ? Math.round(worldCenter.y / GRID_SIZE) * GRID_SIZE : worldCenter.y,
    };

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId ? { ...y, bins: [...y.bins, newBin] } : y
      ),
    }));
    onSelectAsset(newBin.id);
  };

  const handleAddSpecialMarker = (markerType: 'chester-x' | 'chester-x1' | 'junction-box' | 'fan-control') => {
    if (!activeYard || !editMode) return;

    const worldCenter = screenToWorld(dimensions.width / 2, dimensions.height / 2);
    const labelPrefix = 
      markerType === 'chester-x' 
        ? 'Chester-X' 
        : markerType === 'chester-x1' 
        ? 'Chester-X1' 
        : markerType === 'junction-box'
        ? 'Junction Box'
        : 'Fan Control';
    const markerName = nextNumberedName(
      activeYard.bins.filter((b) => b.type === markerType).map((b) => b.name),
      `${labelPrefix} `
    );

    const newMarker: MarkerAsset = {
      id: generateAssetId(),
      type: markerType,
      name: markerName,
      diameter: (markerType === 'junction-box' || markerType === 'fan-control') ? '6' : '5',
      notes: '',
      x: snapToGrid ? Math.round(worldCenter.x / GRID_SIZE) * GRID_SIZE : worldCenter.x,
      y: snapToGrid ? Math.round(worldCenter.y / GRID_SIZE) * GRID_SIZE : worldCenter.y,
    };

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId ? { ...y, bins: [...y.bins, newMarker] } : y
      ),
    }));
    onSelectAsset(newMarker.id);
  };

  const handleAddZoneBox = () => {
    if (!activeYard || !editMode) return;

    const worldCenter = screenToWorld(dimensions.width / 2, dimensions.height / 2);
    const newZone: ZoneAsset = {
      id: generateAssetId(),
      type: 'zone',
      name: '',
      width: '60',
      height: '40',
      notes: '',
      x: snapToGrid ? Math.round(worldCenter.x / GRID_SIZE) * GRID_SIZE : worldCenter.x,
      y: snapToGrid ? Math.round(worldCenter.y / GRID_SIZE) * GRID_SIZE : worldCenter.y,
    };

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId ? { ...y, bins: [...y.bins, newZone] } : y
      ),
    }));
    onSelectAsset(newZone.id);
  };

  const handleDeleteAsset = useCallback(() => {
    if (!editMode) return;
    const idsToDelete = selectedAssetIds.length > 0
      ? selectedAssetIds
      : (selectedAssetId !== null ? [selectedAssetId] : []);

    if (idsToDelete.length === 0) return;

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) => {
        if (y.id !== prev.activeYardId) return y;
        return {
          ...y,
          bins: y.bins.filter((b) => !idsToDelete.includes(b.id)),
          wires: (y.wires || []).filter((w) => !idsToDelete.includes(w.fromId) && !idsToDelete.includes(w.toId)),
        };
      }),
    }));

    setSelectedAssetIds([]);
    onSelectAsset(null);
  }, [selectedAssetId, selectedAssetIds, onUpdateProject, onSelectAsset, editMode]);

  const handleDuplicateAsset = useCallback(() => {
    if (!editMode) return;
    const idsToDuplicate = selectedAssetIds.length > 0
      ? selectedAssetIds
      : (selectedAssetId !== null ? [selectedAssetId] : []);

    if (idsToDuplicate.length === 0 || !activeYard) return;

    const binsToDup = activeYard.bins.filter((b) => idsToDuplicate.includes(b.id));
    if (binsToDup.length === 0) return;

    // Bins keep the diameter-based naming used when adding a new bin
    // (nextDiameterBinName), tracking names assigned earlier in this same
    // duplicate batch so duplicating several same-diameter bins at once
    // doesn't hand out the same name twice.
    const binNamesInUse = activeYard.bins.filter((b) => b.type === 'bin').map((b) => b.name);

    const newBins = binsToDup.map((b, index) => {
      let newName = '';
      if (b.type === 'bin') {
        newName = nextDiameterBinName(binNamesInUse, parseFloat((b as BinAsset).diameter));
        binNamesInUse.push(newName);
      } else if (b.type === 'chester-x' || b.type === 'chester-x1' || b.type === 'junction-box' || b.type === 'fan-control') {
        const type = b.type;
        const prefix = 
          type === 'chester-x' 
            ? 'Chester-X' 
            : type === 'chester-x1' 
            ? 'Chester-X1' 
            : type === 'junction-box'
            ? 'Junction Box'
            : 'Fan Control';
        
        const currentName = b.name || prefix;
        const cleanName = currentName.replace(/\s*\(?copy\)?\s*$/i, '').trim();
        const numberMatch = cleanName.match(/^(.*?)\s+(\d+)$/);
        
        let basePart = prefix;
        let originalNum = 0;
        if (numberMatch) {
          basePart = numberMatch[1];
          originalNum = parseInt(numberMatch[2], 10);
        } else {
          basePart = cleanName;
        }

        const sameTypeBins = activeYard.bins.filter((sb) => sb.type === type);
        let maxNum = originalNum || 0;
        sameTypeBins.forEach((sb) => {
          const bClean = sb.name.replace(/\s*\(?copy\)?\s*$/i, '').trim();
          const match = bClean.match(new RegExp('^' + escapeRegExp(basePart) + '\\s+(\\d+)$', 'i'));
          if (match) {
            const num = parseInt(match[1], 10);
            if (num > maxNum) {
              maxNum = num;
            }
          }
        });

        const nextNum = (maxNum > 0 ? maxNum : 1) + 1 + index;
        newName = `${basePart} ${nextNum}`;
      } else {
        newName = b.name ? `${b.name} (Copy)` : '';
      }

      return {
        ...JSON.parse(JSON.stringify(b)),
        id: generateAssetId(),
        x: b.x + 40,
        y: b.y + 40,
        name: newName,
      };
    });

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId ? { ...y, bins: [...y.bins, ...newBins] } : y
      ),
    }));

    const newIds = newBins.map((b) => b.id);
    handleSetSelectedAssetIds(newIds);
  }, [selectedAssetId, selectedAssetIds, activeYard, onUpdateProject, editMode]);

  const handleDistributeAssets = useCallback(
    (mode: 'horizontal' | 'vertical') => {
      if (!activeYard || !editMode) return;

      let targetIds =
        selectedAssetIds.length >= 2
          ? selectedAssetIds
          : selectedAssetId !== null
          ? [selectedAssetId]
          : [];

      let targets = activeYard.bins.filter((b) => targetIds.includes(b.id));

      // Fallback: if fewer than 2 items are selected, distribute all standard grain bins in the active yard
      if (targets.length < 2) {
        targets = activeYard.bins.filter((b) => b.type === 'bin');
      }

      if (targets.length < 2) return;

      const updatedMap = new Map<number, { x: number; y: number }>();

      if (mode === 'horizontal') {
        const sorted = [...targets].sort((a, b) => a.x - b.x);
        const minX = sorted[0].x;
        const maxX = sorted[sorted.length - 1].x;
        const count = sorted.length;
        const totalY = sorted.reduce((sum, b) => sum + b.y, 0);
        const avgY = totalY / count;

        const isCollapsed = maxX === minX;
        const defaultStep = isCollapsed ? 100 : (maxX - minX) / (count - 1);

        sorted.forEach((b, index) => {
          let newX = minX + index * defaultStep;
          if (snapToGrid) {
            newX = Math.round(newX / GRID_SIZE) * GRID_SIZE;
          }
          let newY = avgY;
          if (snapToGrid) {
            newY = Math.round(newY / GRID_SIZE) * GRID_SIZE;
          }
          updatedMap.set(b.id, { x: newX, y: newY });
        });
      } else if (mode === 'vertical') {
        const sorted = [...targets].sort((a, b) => a.y - b.y);
        const minY = sorted[0].y;
        const maxY = sorted[sorted.length - 1].y;
        const count = sorted.length;
        const totalX = sorted.reduce((sum, b) => sum + b.x, 0);
        const avgX = totalX / count;

        const isCollapsed = maxY === minY;
        const defaultStep = isCollapsed ? 100 : (maxY - minY) / (count - 1);

        sorted.forEach((b, index) => {
          let newY = minY + index * defaultStep;
          if (snapToGrid) {
            newY = Math.round(newY / GRID_SIZE) * GRID_SIZE;
          }
          let newX = avgX;
          if (snapToGrid) {
            newX = Math.round(newX / GRID_SIZE) * GRID_SIZE;
          }
          updatedMap.set(b.id, { x: newX, y: newY });
        });
      }

      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) => {
          if (y.id !== prev.activeYardId) return y;
          return {
            ...y,
            bins: y.bins.map((b) => {
              if (updatedMap.has(b.id)) {
                const pos = updatedMap.get(b.id)!;
                return { ...b, x: pos.x, y: pos.y };
              }
              return b;
            }),
          };
        }),
      }));
    },
    [activeYard, selectedAssetIds, selectedAssetId, snapToGrid, onUpdateProject, editMode]
  );

  const handleAlignAssets = useCallback(
    (mode: 'left' | 'center' | 'right' | 'top' | 'bottom') => {
      if (!activeYard || !editMode || selectedAssetIds.length < 2) return;

      const targets = activeYard.bins.filter((b) => selectedAssetIds.includes(b.id));
      if (targets.length < 2) return;

      // Half-extent of each asset's footprint, so edge alignment lines up
      // actual edges rather than just center points.
      const getHalfWidth = (b: Asset) => {
        if (b.type === 'zone') {
          return ((parseFloat((b as ZoneAsset).width) || 20) * BASE_SCALE) / 2;
        }
        const defaultDia = b.type === 'junction-box' || b.type === 'fan-control' ? 6 : 5;
        const dia = parseFloat((b as any).diameter) || defaultDia;
        return (dia / 2) * BASE_SCALE;
      };
      const getHalfHeight = (b: Asset) => {
        if (b.type === 'zone') {
          return ((parseFloat((b as ZoneAsset).height) || 20) * BASE_SCALE) / 2;
        }
        return getHalfWidth(b);
      };

      if (mode === 'top' || mode === 'bottom') {
        const referenceY =
          mode === 'top'
            ? Math.min(...targets.map((b) => b.y - getHalfHeight(b)))
            : Math.max(...targets.map((b) => b.y + getHalfHeight(b)));
        const updatedMap = new Map<number, number>();
        targets.forEach((b) => {
          let newY = mode === 'top' ? referenceY + getHalfHeight(b) : referenceY - getHalfHeight(b);
          if (snapToGrid) newY = Math.round(newY / GRID_SIZE) * GRID_SIZE;
          updatedMap.set(b.id, newY);
        });

        onUpdateProject((prev) => ({
          ...prev,
          yards: prev.yards.map((y) => {
            if (y.id !== prev.activeYardId) return y;
            return {
              ...y,
              bins: y.bins.map((b) => (updatedMap.has(b.id) ? { ...b, y: updatedMap.get(b.id)! } : b)),
            };
          }),
        }));
        return;
      }

      let referenceX: number;
      if (mode === 'center') {
        referenceX = targets.reduce((sum, b) => sum + b.x, 0) / targets.length;
      } else if (mode === 'left') {
        referenceX = Math.min(...targets.map((b) => b.x - getHalfWidth(b)));
      } else {
        referenceX = Math.max(...targets.map((b) => b.x + getHalfWidth(b)));
      }

      const updatedMap = new Map<number, number>();
      targets.forEach((b) => {
        let newX: number;
        if (mode === 'center') newX = referenceX;
        else if (mode === 'left') newX = referenceX + getHalfWidth(b);
        else newX = referenceX - getHalfWidth(b);
        if (snapToGrid) newX = Math.round(newX / GRID_SIZE) * GRID_SIZE;
        updatedMap.set(b.id, newX);
      });

      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) => {
          if (y.id !== prev.activeYardId) return y;
          return {
            ...y,
            bins: y.bins.map((b) => (updatedMap.has(b.id) ? { ...b, x: updatedMap.get(b.id)! } : b)),
          };
        }),
      }));
    },
    [activeYard, selectedAssetIds, snapToGrid, onUpdateProject, editMode]
  );

  // Setup Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if focus is in text inputs or textarea
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT'
      ) {
        return;
      }

      if (!editMode) return;

      const hasSelection = selectedAssetIds.length > 0 || selectedAssetId !== null;

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (hasSelection) {
          handleDeleteAsset();
          e.preventDefault();
        }
      }

      if ((e.metaKey || e.ctrlKey) && e.key === 'd') {
        if (hasSelection) {
          handleDuplicateAsset();
          e.preventDefault();
        }
      }

      // Arrow key movement for selected assets
      const idsToMove = selectedAssetIds.length > 0
        ? selectedAssetIds
        : (selectedAssetId !== null ? [selectedAssetId] : []);

      if (idsToMove.length > 0) {
        let dx = 0;
        let dy = 0;
        const step = snapToGrid ? GRID_SIZE : 1;
        if (e.key === 'ArrowUp') {
          dy = -step;
        } else if (e.key === 'ArrowDown') {
          dy = step;
        } else if (e.key === 'ArrowLeft') {
          dx = -step;
        } else if (e.key === 'ArrowRight') {
          dx = step;
        }

        if (dx !== 0 || dy !== 0) {
          e.preventDefault();
          onUpdateProject((prev) => ({
            ...prev,
            yards: prev.yards.map((y) =>
              y.id === prev.activeYardId
                ? {
                    ...y,
                    bins: y.bins.map((b) =>
                      idsToMove.includes(b.id)
                        ? { ...b, x: b.x + dx, y: b.y + dy }
                        : b
                    ),
                  }
                : y
            ),
          }));
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedAssetId, selectedAssetIds, snapToGrid, onUpdateProject, handleDeleteAsset, handleDuplicateAsset, editMode]);

  const handleUpdateAssetProperty = (key: string, value: any) => {
    if (!editMode) return;
    // Dimension fields feed directly into the diagram's scale calculation
    // (pixelsPerFoot = 400 / max(...)). A zero, negative, or non-numeric
    // value here would silently break the whole diagram, so guard it here
    // rather than only hinting at a minimum via the input's `min` attribute
    // (which doesn't actually block a typed value in most browsers).
    const dimensionFields = ['diameter', 'eaveHeight', 'totalHeight', 'width', 'height'];
    let safeValue = value;
    if (dimensionFields.includes(key)) {
      const parsed = parseFloat(value);
      if (value === '' || isNaN(parsed)) {
        // Allow an empty/in-progress field while the person is typing
        safeValue = value;
      } else if (parsed <= 0) {
        safeValue = '0.1';
      }
    }

    // Mass edit: changing a dimension field (diameter, eave height, ...)
    // while multiple assets are selected applies to every selected asset
    // that has that field, not just the last-clicked one - editing a batch
    // of same-size GBs one at a time was the friction this removes. Name,
    // notes, and model number stay single-asset only since those are
    // inherently per-bin, not something you'd want forced identical.
    const massEditableFields = ['diameter', 'eaveHeight', 'totalHeight', 'hopperConeHeight', 'width', 'height'];
    const applyToAllSelected = massEditableFields.includes(key) && selectedAssetIds.length > 1;
    const targetIds = applyToAllSelected ? selectedAssetIds : [selectedAssetId];

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) =>
        y.id === prev.activeYardId
          ? {
              ...y,
              bins: y.bins.map((b) => {
                if (!targetIds.includes(b.id)) return b;
                // Only guard against cross-type bleed during an actual mass
                // edit (e.g. 'width' landing on a bin via a mixed
                // bin+zone selection). For a single-asset edit, always
                // apply it - the field being previously unset on that one
                // asset (an older saved bin predating this field, e.g.)
                // must not silently block setting it now.
                if (applyToAllSelected && !(key in b)) return b;
                const updated = { ...b, [key]: safeValue };
                if (key === 'eaveHeight' && b.type === 'bin') {
                  updated.rings = Math.round(parseFloat(safeValue) / 4).toString();
                }
                return updated;
              }),
            }
          : y
      ),
    }));
  };

  const handleSaveWire = (type: 'cat5' | 'female-link') => {
    if (!editMode || !activeYard || !wiringState || wiringState.fromAssetId === null || !wiringState.toAssetId) return;
    const fromId = wiringState.fromAssetId;
    const toId = wiringState.toAssetId;

    onUpdateProject((prev) => ({
      ...prev,
      yards: prev.yards.map((y) => {
        if (y.id !== prev.activeYardId) return y;
        const currentWires = y.wires || [];
        const newWire = {
          id: generateAssetId(),
          fromId,
          toId,
          type,
        };
        return {
          ...y,
          wires: [...currentWires, newWire],
        };
      }),
    }));

    setWiringState(null);
  };

  const getAssetsInSelectionBox = (box: { startX: number; startY: number; currentX: number; currentY: number }) => {
    if (!activeYard) return [];
    const minX = Math.min(box.startX, box.currentX);
    const maxX = Math.max(box.startX, box.currentX);
    const minY = Math.min(box.startY, box.currentY);
    const maxY = Math.max(box.startY, box.currentY);

    return activeYard.bins
      .filter((b) => {
        return b.x >= minX && b.x <= maxX && b.y >= minY && b.y <= maxY;
      })
      .map((b) => b.id);
  };

  // Mouse Interaction handlers
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || !activeYard) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const worldPos = screenToWorld(mouseX, mouseY);

    // If we clicked a wire's midpoint handle: track it as a potential drag.
    // A plain click (released without meaningful movement) still deletes
    // the wire, same as before. Dragging instead bends the wire through
    // wherever the mouse moves, while both endpoints stay snapped in place.
    if (hoveredWireId !== null && editMode) {
      wireBendInfoRef.current = {
        active: true,
        wireId: hoveredWireId,
        startScreenX: mouseX,
        startScreenY: mouseY,
        hasMoved: false,
      };
      return;
    }

    // If wiring mode is active, handle node selection
    if (wiringState?.active) {
      const nonZones = activeYard.bins.filter((b) => b.type !== 'zone');
      const zones = activeYard.bins.filter((b) => b.type === 'zone');
      let clickedBin = [...nonZones].reverse().find((b) => {
        const defaultDia = (b.type === 'junction-box' || b.type === 'fan-control') ? 6 : 5;
        const dia = parseFloat((b as any).diameter) || defaultDia;
        const r = (dia / 2) * BASE_SCALE;
        const dist = Math.sqrt(Math.pow(worldPos.x - b.x, 2) + Math.pow(worldPos.y - b.y, 2));
        return dist < r;
      });

      if (!clickedBin) {
        clickedBin = [...zones].reverse().find((b) => {
          const zone = b as ZoneAsset;
          const w = (parseFloat(zone.width) || 20) * BASE_SCALE;
          const h = (parseFloat(zone.height) || 20) * BASE_SCALE;
          return (
            worldPos.x >= zone.x - w / 2 &&
            worldPos.x <= zone.x + w / 2 &&
            worldPos.y >= zone.y - h / 2 &&
            worldPos.y <= zone.y + h / 2
          );
        });
      }

      if (clickedBin) {
        if (wiringState.fromAssetId === null) {
          setWiringState({ ...wiringState, fromAssetId: clickedBin.id });
        } else if (clickedBin.id !== wiringState.fromAssetId) {
          setWiringState({ ...wiringState, toAssetId: clickedBin.id, showLabelInput: true });
        }
      }
      return;
    }

    // 1. Zone Resize handle check
    if (selectedAsset && selectedAsset.type === 'zone') {
      const zoneBin = selectedAsset as ZoneAsset;
      const w = (parseFloat(zoneBin.width) || 20) * BASE_SCALE;
      const h = (parseFloat(zoneBin.height) || 20) * BASE_SCALE;
      const hx = zoneBin.x + w / 2;
      const hy = zoneBin.y + h / 2;

      const dx = (worldPos.x - hx) * view.scale;
      const dy = (worldPos.y - hy) * view.scale;
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist < 15 && editMode) {
        resizeInfoRef.current = {
          active: true,
          anchorX: zoneBin.x - w / 2,
          anchorY: zoneBin.y - h / 2,
        };
        return;
      }
    }

    // 2. Select / Click detection
    const nonZones = activeYard.bins.filter((b) => b.type !== 'zone');
    const zones = activeYard.bins.filter((b) => b.type === 'zone');

    let clickedBin = [...nonZones].reverse().find((b) => {
      const defaultDia = (b.type === 'junction-box' || b.type === 'fan-control') ? 6 : 5;
      const dia = parseFloat((b as any).diameter) || defaultDia;
      const r = (dia / 2) * BASE_SCALE;
      const dist = Math.sqrt(Math.pow(worldPos.x - b.x, 2) + Math.pow(worldPos.y - b.y, 2));
      return dist < r;
    });

    if (!clickedBin) {
      clickedBin = [...zones].reverse().find((b) => {
        const zone = b as ZoneAsset;
        const w = (parseFloat(zone.width) || 20) * BASE_SCALE;
        const h = (parseFloat(zone.height) || 20) * BASE_SCALE;
        return (
          worldPos.x >= zone.x - w / 2 &&
          worldPos.x <= zone.x + w / 2 &&
          worldPos.y >= zone.y - h / 2 &&
          worldPos.y <= zone.y + h / 2
        );
      });
    }

    if (clickedBin) {
      const isShift = e.shiftKey;
      let nextSelectedIds = [...selectedAssetIds];

      if (isShift) {
        if (nextSelectedIds.includes(clickedBin.id)) {
          nextSelectedIds = nextSelectedIds.filter((id) => id !== clickedBin.id);
        } else {
          nextSelectedIds.push(clickedBin.id);
        }
      } else {
        if (!nextSelectedIds.includes(clickedBin.id)) {
          nextSelectedIds = [clickedBin.id];
        }
      }

      handleSetSelectedAssetIds(nextSelectedIds);

      if (editMode) {
        const dragIds = nextSelectedIds.includes(clickedBin.id) ? nextSelectedIds : [clickedBin.id];

        dragInfoRef.current = {
          active: true,
          offset: { x: worldPos.x - clickedBin.x, y: worldPos.y - clickedBin.y },
          startWorldPos: { x: worldPos.x, y: worldPos.y },
          startPositions: dragIds.map((id) => {
            const b = activeYard.bins.find((bin) => bin.id === id);
            return { id, x: b?.x || 0, y: b?.y || 0 };
          }),
        };
      }
    } else {
      // Empty space clicked
      if (selectionMode === 'select') {
        if (!e.shiftKey) {
          handleSetSelectedAssetIds([]);
        }
        setSelectionBox({
          startX: worldPos.x,
          startY: worldPos.y,
          currentX: worldPos.x,
          currentY: worldPos.y,
        });
      } else {
        if (!e.shiftKey) {
          handleSetSelectedAssetIds([]);
        }
        panInfoRef.current = {
          active: true,
          start: { x: mouseX - view.x, y: mouseY - view.y },
        };
      }
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || !activeYard) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const worldPos = screenToWorld(mouseX, mouseY);

    // If wiring is active, keep track of cursor world position for line previewing
    if (wiringState?.active) {
      setMouseWorldPos(worldPos);
    }

    // Update selection box if active
    if (selectionBox) {
      setSelectionBox({
        ...selectionBox,
        currentX: worldPos.x,
        currentY: worldPos.y,
      });
      return;
    }

    // Actively bending a wire: update its bend point as the mouse moves.
    // The endpoints are never touched here, so they stay snapped to
    // whatever assets they're connected to.
    if (wireBendInfoRef.current.active && wireBendInfoRef.current.wireId !== null) {
      const dxScreen = mouseX - wireBendInfoRef.current.startScreenX;
      const dyScreen = mouseY - wireBendInfoRef.current.startScreenY;
      if (!wireBendInfoRef.current.hasMoved && Math.hypot(dxScreen, dyScreen) > 4) {
        wireBendInfoRef.current.hasMoved = true;
      }
      if (wireBendInfoRef.current.hasMoved) {
        const bendWireId = wireBendInfoRef.current.wireId;
        onUpdateProject((prev) => ({
          ...prev,
          yards: prev.yards.map((y) => {
            if (y.id !== prev.activeYardId) return y;
            return {
              ...y,
              wires: (y.wires || []).map((w) =>
                w.id === bendWireId ? { ...w, bendX: worldPos.x, bendY: worldPos.y } : w
              ),
            };
          }),
        }));
      }
      return;
    }

    // Track hover information if not actively dragging/panning/resizing
    const isInteracting =
      dragInfoRef.current.active ||
      panInfoRef.current.active ||
      resizeInfoRef.current.active ||
      wireBendInfoRef.current.active;

    // Track hovered wire delete button
    let foundHoveredWireId: number | null = null;
    if (!isInteracting && !wiringState?.active) {
      const wires = activeYard.wires || [];
      for (const wire of wires) {
        const fromAsset = activeYard.bins.find((b) => b.id === wire.fromId);
        const toAsset = activeYard.bins.find((b) => b.id === wire.toId);
        if (!fromAsset || !toAsset) continue;

        const x1 = fromAsset.x;
        const y1 = fromAsset.y;
        const x2 = toAsset.x;
        const y2 = toAsset.y;

        const { curveMidX, curveMidY } = getWireCurve(x1, y1, x2, y2, wire);

        const dist = Math.sqrt(Math.pow(worldPos.x - curveMidX, 2) + Math.pow(worldPos.y - curveMidY, 2));
        if (dist < 10 / view.scale) {
          foundHoveredWireId = wire.id;
          break;
        }
      }
    }
    setHoveredWireId(foundHoveredWireId);

    if (isInteracting) {
      setHoveredBin(null);
      setHoverPos(null);
    } else {
      let hovered = null;
      if (foundHoveredWireId === null) {
        const nonZones = activeYard.bins.filter((b) => b.type !== 'zone');
        const zones = activeYard.bins.filter((b) => b.type === 'zone');

        hovered = [...nonZones].reverse().find((b) => {
          const defaultDia = (b.type === 'junction-box' || b.type === 'fan-control') ? 6 : 5;
          const dia = parseFloat((b as any).diameter) || defaultDia;
          const r = (dia / 2) * BASE_SCALE;
          const dist = Math.sqrt(Math.pow(worldPos.x - b.x, 2) + Math.pow(worldPos.y - b.y, 2));
          return dist < r;
        });

        if (!hovered) {
          hovered = [...zones].reverse().find((b) => {
            const zone = b as ZoneAsset;
            const w = (parseFloat(zone.width) || 20) * BASE_SCALE;
            const h = (parseFloat(zone.height) || 20) * BASE_SCALE;
            return (
              worldPos.x >= zone.x - w / 2 &&
              worldPos.x <= zone.x + w / 2 &&
              worldPos.y >= zone.y - h / 2 &&
              worldPos.y <= zone.y + h / 2
            );
          });
        }
      }

      if (hovered) {
        setHoveredBin(hovered);
        setHoverPos({ x: mouseX, y: mouseY });
      } else {
        setHoveredBin(null);
        setHoverPos(null);
      }
    }

    // Set cursors
    let hoverResizeHandle = false;
    if (selectedAsset && selectedAsset.type === 'zone') {
      const zoneBin = selectedAsset as ZoneAsset;
      const w = (parseFloat(zoneBin.width) || 20) * BASE_SCALE;
      const h = (parseFloat(zoneBin.height) || 20) * BASE_SCALE;
      const hx = zoneBin.x + w / 2;
      const hy = zoneBin.y + h / 2;

      const dx = (worldPos.x - hx) * view.scale;
      const dy = (worldPos.y - hy) * view.scale;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 15) hoverResizeHandle = true;
    }

    if (wiringState?.active) {
      canvasRef.current.style.cursor = 'crosshair';
    } else if (resizeInfoRef.current.active || hoverResizeHandle) {
      canvasRef.current.style.cursor = 'se-resize';
    } else if (wireBendInfoRef.current.active) {
      canvasRef.current.style.cursor = 'grabbing';
    } else if (dragInfoRef.current.active) {
      canvasRef.current.style.cursor = 'grabbing';
    } else if (foundHoveredWireId !== null) {
      canvasRef.current.style.cursor = 'grab';
    } else if (selectionBox) {
      canvasRef.current.style.cursor = 'crosshair';
    } else {
      canvasRef.current.style.cursor = selectionMode === 'pan' ? 'grab' : 'default';
    }

    // Process Drag / Resize / Pan
    if (resizeInfoRef.current.active && selectedAsset && resizeInfoRef.current.anchorX !== undefined && resizeInfoRef.current.anchorY !== undefined) {
      const ax = resizeInfoRef.current.anchorX;
      const ay = resizeInfoRef.current.anchorY;

      let newW = snapToGrid ? Math.round((worldPos.x - ax) / GRID_SIZE) * GRID_SIZE : (worldPos.x - ax);
      let newH = snapToGrid ? Math.round((worldPos.y - ay) / GRID_SIZE) * GRID_SIZE : (worldPos.y - ay);
      newW = Math.max(snapToGrid ? GRID_SIZE * 2 : 2, newW);
      newH = Math.max(snapToGrid ? GRID_SIZE * 2 : 2, newH);

      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) =>
          y.id === prev.activeYardId
            ? {
                ...y,
                bins: y.bins.map((b) =>
                  b.id === selectedAssetId
                    ? {
                        ...b,
                        width: (newW / BASE_SCALE).toFixed(1),
                        height: (newH / BASE_SCALE).toFixed(1),
                        x: ax + newW / 2,
                        y: ay + newH / 2,
                      }
                    : b
                ),
              }
            : y
        ),
      }));
    } else if (dragInfoRef.current.active && dragInfoRef.current.startPositions && dragInfoRef.current.startWorldPos) {
      const dx = worldPos.x - dragInfoRef.current.startWorldPos.x;
      const dy = worldPos.y - dragInfoRef.current.startWorldPos.y;
      const isSingleDrag = dragInfoRef.current.startPositions.length === 1;

      onUpdateProject((prev) => ({
        ...prev,
        yards: prev.yards.map((y) => {
          if (y.id !== prev.activeYardId) return y;
          return {
            ...y,
            bins: y.bins.map((b) => {
              const startPos = dragInfoRef.current.startPositions?.find((sp) => sp.id === b.id);
              if (!startPos) return b;

              let targetX = startPos.x + dx;
              let targetY = startPos.y + dy;

              if (snapToGrid) {
                targetX = Math.round(targetX / GRID_SIZE) * GRID_SIZE;
                targetY = Math.round(targetY / GRID_SIZE) * GRID_SIZE;
              }

              if (isSingleDrag && snapToObject) {
                const SNAP_DISTANCE = 15;
                let closestXDist = SNAP_DISTANCE;
                let closestYDist = SNAP_DISTANCE;

                y.bins.forEach((otherB) => {
                  if (otherB.id === b.id) return;

                  const diffX = Math.abs(targetX - otherB.x);
                  if (diffX < closestXDist) {
                    closestXDist = diffX;
                    targetX = otherB.x;
                  }

                  const diffY = Math.abs(targetY - otherB.y);
                  if (diffY < closestYDist) {
                    closestYDist = diffY;
                    targetY = otherB.y;
                  }
                });
              }

              return { ...b, x: targetX, y: targetY };
            }),
          };
        }),
      }));
    } else if (panInfoRef.current.active) {
      setView({
        ...view,
        x: mouseX - panInfoRef.current.start.x,
        y: mouseY - panInfoRef.current.start.y,
      });
    }
  };

  const handleMouseUp = (e?: React.MouseEvent<HTMLCanvasElement>) => {
    dragInfoRef.current.active = false;
    panInfoRef.current.active = false;
    resizeInfoRef.current.active = false;

    if (wireBendInfoRef.current.active) {
      const { wireId, hasMoved } = wireBendInfoRef.current;
      if (!hasMoved && wireId !== null) {
        // No real movement happened - treat it as the original click-to-delete.
        onUpdateProject((prev) => ({
          ...prev,
          yards: prev.yards.map((y) => {
            if (y.id !== prev.activeYardId) return y;
            return {
              ...y,
              wires: (y.wires || []).filter((w) => w.id !== wireId),
            };
          }),
        }));
        setHoveredWireId(null);
      }
      wireBendInfoRef.current = { active: false, wireId: null, startScreenX: 0, startScreenY: 0, hasMoved: false };
    }

    if (selectionBox) {
      const ids = getAssetsInSelectionBox(selectionBox);
      const isShift = e ? e.shiftKey : false;

      if (isShift) {
        const union = [...selectedAssetIds];
        ids.forEach((id) => {
          if (!union.includes(id)) {
            union.push(id);
          }
        });
        handleSetSelectedAssetIds(union);
      } else {
        handleSetSelectedAssetIds(ids);
      }
      setSelectionBox(null);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (!canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const worldPos = screenToWorld(mouseX, mouseY);

    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    const newScale = Math.min(Math.max(view.scale * factor, 0.1), 10);
    setView({
      x: mouseX - worldPos.x * newScale,
      y: mouseY - worldPos.y * newScale,
      scale: newScale,
    });
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || !activeYard) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const worldPos = screenToWorld(mouseX, mouseY);

    const clickedBin = [...activeYard.bins].reverse().find((b) => {
      if (b.type !== 'bin') return false;
      const r = ((parseFloat(b.diameter) || 36) / 2) * BASE_SCALE;
      return Math.sqrt(Math.pow(worldPos.x - b.x, 2) + Math.pow(worldPos.y - b.y, 2)) < r;
    });

    if (clickedBin) {
      onSelectBinInEstimator(clickedBin.id);
    }
  };

  const resetView = () => {
    if (!activeYard || !activeYard.bins || activeYard.bins.length === 0) {
      setView({ x: 0, y: 0, scale: 1.0 });
      return;
    }

    // Prioritize centering on actual standard grain bins. If none, fall back to all items (markers, zones, etc.)
    let targetBins = activeYard.bins.filter((b) => b.type === 'bin');
    if (targetBins.length === 0) {
      targetBins = activeYard.bins;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    targetBins.forEach((b) => {
      let rX = 0;
      let rY = 0;
      if (b.type === 'zone') {
        rX = ((parseFloat((b as any).width) || 20) * BASE_SCALE) / 2;
        rY = ((parseFloat((b as any).height) || 20) * BASE_SCALE) / 2;
      } else {
        const dia = parseFloat((b as any).diameter) || (b.type === 'junction-box' ? 6 : 5);
        rX = (dia / 2) * BASE_SCALE;
        rY = (dia / 2) * BASE_SCALE;
      }

      minX = Math.min(minX, b.x - rX);
      maxX = Math.max(maxX, b.x + rX);
      minY = Math.min(minY, b.y - rY);
      maxY = Math.max(maxY, b.y + rY);
    });

    const boxWidth = maxX - minX;
    const boxHeight = maxY - minY;

    // Use a comfortable safety padding around the items
    const padding = 60;
    const targetWidth = dimensions.width - 2 * padding;
    const targetHeight = dimensions.height - 2 * padding;

    let scale = 1.0;
    if (boxWidth > 0 && boxHeight > 0) {
      const scaleX = targetWidth / boxWidth;
      const scaleY = targetHeight / boxHeight;
      // Clamp scale to a reasonable and usable visual range (e.g., 0.3x to 2.5x zoom)
      scale = Math.max(0.3, Math.min(2.5, Math.min(scaleX, scaleY)));
    }

    const boxCenterX = (minX + maxX) / 2;
    const boxCenterY = (minY + maxY) / 2;

    const viewX = dimensions.width / 2 - boxCenterX * scale;
    const viewY = dimensions.height / 2 - boxCenterY * scale;

    setView({ x: viewX, y: viewY, scale });
  };

  return (
    <div id="view-planner" className="flex-1 flex h-full w-full overflow-hidden">
      {/* Planner Sidebar */}
      <aside className="w-52 bg-surface border-r border-line flex flex-col z-10 shrink-0">
        <div className="flex-grow overflow-y-auto p-3.5 space-y-4 bg-surface custom-scrollbar">
          {/* Multi-select actions (Select/Pan, Distribution, Snap, Reset View,
              and Wire Thickness all now live in the top toolbar) */}
          {selectedAssetIds.length > 1 && (
            <div className="p-2 bg-surface border border-line rounded-lg space-y-2">
              <div className="text-[10px] text-ink-soft font-bold flex justify-between items-center">
                <span>{selectedAssetIds.length} Assets Selected</span>
                <button
                  onClick={() => handleSetSelectedAssetIds([])}
                  className="text-[9px] text-ink-soft hover:text-ink-soft font-normal underline cursor-pointer"
                >
                  Clear
                </button>
              </div>

              <div className={`flex gap-1.5 ${editLockedClass}`}>
                <button
                  onClick={handleDuplicateAsset}
                  className="flex-1 py-1 bg-surface hover:bg-line text-ink-soft border border-line rounded text-[10px] font-extrabold transition-colors cursor-pointer text-center"
                  title="Duplicate selected assets"
                >
                  Duplicate
                </button>
                <button
                  onClick={handleDeleteAsset}
                  className="flex-1 py-1 bg-red-950/40 hover:bg-red-950/60 text-red-400 border border-red-900/50 rounded text-[10px] font-extrabold transition-colors cursor-pointer text-center"
                  title="Delete selected assets"
                >
                  Delete
                </button>
              </div>
            </div>
          )}

          {/* Add to Yard: collapses once something is selected so the
              properties panel below doesn't sit under a wall of add-new
              controls. */}
          <button
            type="button"
            onClick={() => setIsAddPanelExpanded((prev) => !prev)}
            className="w-full flex items-center justify-between text-[10px] font-bold uppercase tracking-widest text-ink-soft cursor-pointer hover:text-ink transition-colors"
          >
            <span>Add to Yard</span>
            <ChevronDown
              size={13}
              className={`transition-transform ${isAddPanelExpanded ? 'rotate-180' : ''}`}
            />
          </button>

          {isAddPanelExpanded && (
            <div className="space-y-4">
          {/* Markers and Zones */}
          <section>
            <h2 className="text-[10px] font-bold uppercase tracking-widest text-ink-soft mb-2 flex items-center gap-2">
              Markers &amp; Zones
            </h2>
            <div className={`space-y-2 ${editLockedClass}`}>
              {/* Squeezed quick-add grid of stacked buttons */}
              <div className="flex flex-col gap-1.5 w-full">
                <button
                  onClick={() => handleAddSpecialMarker('chester-x')}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-red-500/50 hover:bg-red-500/5 text-red-500 text-xs font-bold transition-all cursor-pointer text-left"
                  title="Quick Add Chester-X"
                >
                  <span className="font-black text-sm w-4 text-center shrink-0">X</span>
                  <span className="text-ink-soft font-bold text-[11px]">Chester-X</span>
                </button>
                <button
                  onClick={() => handleAddSpecialMarker('chester-x1')}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-blue-500/50 hover:bg-blue-500/5 text-blue-400 text-xs font-bold transition-all cursor-pointer text-left"
                  title="Quick Add Chester-X1"
                >
                  <span className="font-black text-sm w-4 text-center shrink-0">X1</span>
                  <span className="text-ink-soft font-bold text-[11px]">Chester-X1</span>
                </button>
                <button
                  onClick={handleAddZoneBox}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-gold text-xs font-bold transition-all cursor-pointer text-left"
                  title="Quick Add Zone Box"
                >
                  <div className="w-4 flex justify-center shrink-0">
                    <svg
                      className="w-3.5 h-3.5 text-gold"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                    </svg>
                  </div>
                  <span className="text-ink-soft font-bold text-[11px]">Zone Box</span>
                </button>
                <button
                  onClick={() => handleAddSpecialMarker('junction-box')}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-emerald-500/50 hover:bg-emerald-500/5 text-emerald-400 text-xs font-bold transition-all cursor-pointer text-left"
                  title="Quick Add Junction Box"
                >
                  <span className="font-black text-[11px] w-4 text-center shrink-0">JB</span>
                  <span className="text-ink-soft font-bold text-[11px]">Junction Box</span>
                </button>
                <button
                  onClick={() => handleAddSpecialMarker('fan-control')}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-purple-500/50 hover:bg-purple-500/5 text-purple-400 text-xs font-bold transition-all cursor-pointer text-left"
                  title="Quick Add Fan Control"
                >
                  <span className="font-black text-[11px] w-4 text-center shrink-0">FC</span>
                  <span className="text-ink-soft font-bold text-[11px]">Fan Control</span>
                </button>
                <button
                  onClick={() => {
                    if (wiringState?.active) {
                      setWiringState(null);
                    } else {
                      setWiringState({ active: true, fromAssetId: null, toAssetId: null });
                      onSelectAsset(null);
                    }
                  }}
                  className={`flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border transition-all text-xs font-bold text-left cursor-pointer ${
                    wiringState?.active
                      ? 'border-purple-500 bg-purple-500/20 text-purple-400'
                      : 'border-line bg-surface hover:border-purple-500/50 hover:bg-purple-500/5 text-purple-400'
                  }`}
                  title="String electrical/signal wire from one bin or marker to a junction box"
                >
                  <span className="font-black text-sm w-4 text-center shrink-0">⚡</span>
                  <span className="text-ink-soft font-bold text-[11px]">
                    {wiringState?.active ? 'Cancel Wiring' : 'String Wire Tool'}
                  </span>
                </button>
                {activeYard && activeYard.wires && activeYard.wires.length > 0 && (
                  <button
                    onClick={() => {
                      onUpdateProject((prev) => ({
                        ...prev,
                        yards: prev.yards.map((y) => {
                          if (y.id !== prev.activeYardId) return y;
                          return { ...y, wires: [] };
                        }),
                      }));
                    }}
                    className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-red-950 bg-red-950/20 hover:border-red-500/50 hover:bg-red-500/5 text-red-400 text-xs font-bold transition-all cursor-pointer text-left"
                    title="Clear all wire connections on this yard"
                  >
                    <span className="font-black text-sm w-4 text-center shrink-0">🗑️</span>
                    <span className="text-ink-soft font-bold text-[11px]">Clear Wires</span>
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* Add Bin Presets */}
          <section>
            <h2 className="text-[10px] font-bold uppercase tracking-widest text-ink-soft mb-2 flex items-center gap-2">
              Add Bin Unit
            </h2>
            <div className={editLockedClass}>
            <div className="relative mb-2">
              <div className="relative flex items-center">
                <input
                  type="text"
                  value={addBinSearchText}
                  onChange={(e) => {
                    setAddBinSearchText(e.target.value);
                    setIsAddBinSuggestionsOpen(true);
                  }}
                  onFocus={() => setIsAddBinSuggestionsOpen(true)}
                  onBlur={() => setTimeout(() => setIsAddBinSuggestionsOpen(false), 200)}
                  placeholder="Type model"
                  className="w-full bg-surface border border-line text-gold font-bold text-xs p-2.5 pl-8 rounded-lg outline-none focus:border-gold placeholder-ink-soft shadow-sm"
                />
                <Search className="w-3.5 h-3.5 text-ink-soft absolute left-2.5 pointer-events-none" />
                {addBinSearchText && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setAddBinSearchText('');
                      setIsAddBinSuggestionsOpen(false);
                    }}
                    className="absolute right-2.5 text-ink-soft hover:text-gold font-bold text-xs cursor-pointer"
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Suggestions Popover for Add Bin */}
              {isAddBinSuggestionsOpen && addBinSearchText.trim().length > 0 && (
                <div className="absolute top-full left-0 right-0 mt-1 bg-surface border border-gold/40 rounded-xl shadow-2xl z-50 max-h-64 overflow-y-auto divide-y divide-line p-1">
                  {addBinSuggestions.length > 0 ? (
                    addBinSuggestions.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          handleAddBinFromModel(m);
                          setAddBinSearchText('');
                          setIsAddBinSuggestionsOpen(false);
                        }}
                        className="w-full text-left p-2 hover:bg-gold/15 rounded-lg transition-colors flex items-center justify-between group cursor-pointer"
                      >
                        <div>
                          <div className="flex items-center gap-1.5 font-bold text-xs text-gold group-hover:text-gold">
                            <span className="text-ink-soft font-medium">{m.manufacturer}</span>
                            <span className="text-gold bg-gold/10 px-1.5 py-0.5 rounded border border-gold/30">{m.modelNumber}</span>
                          </div>
                          <div className="text-[10px] text-ink-soft mt-0.5">
                            {m.diameterFt}' dia × {m.eaveHeightFt}' eave • <span className="text-ink-soft">{m.category}</span>
                          </div>
                        </div>
                        <span className="text-[10px] font-bold text-gold bg-gold/20 group-hover:bg-gold group-hover:text-ink px-2 py-1 rounded-md transition-colors shrink-0">
                          + Add
                        </span>
                      </button>
                    ))
                  ) : (
                    <div className="p-3 text-center text-xs text-ink-soft italic">
                      No matching model found for "{addBinSearchText}"
                    </div>
                  )}
                </div>
              )}
            </div>
            <div id="bin-presets" className="flex flex-col gap-1.5 w-full">
              {BIN_SIZES.map((size) => (
                <button
                  key={size}
                  onClick={() => handleAddBin(size)}
                  className="flex items-center gap-2.5 w-full py-1.5 px-2.5 rounded-lg border border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-gold transition-all cursor-pointer group text-left text-xs font-bold"
                  title={`Add ${size}' Grain Bin`}
                >
                  <div className="rounded-full border border-gold/40 group-hover:border-gold transition-colors w-3 h-3 border-2 shrink-0"></div>
                  <span className="text-ink-soft group-hover:text-gold font-bold text-[11px]">{size}' Quick Preset</span>
                </button>
              ))}
            </div>
            </div>
          </section>
            </div>
          )}

          {/* Properties Panel */}
          {!editMode && selectedAsset && (
            <div className="flex items-center gap-1.5 -mb-1 text-[9px] font-bold text-amber-600 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
              <Lock className="w-3 h-3 shrink-0" />
              View only — turn on Edit Mode to make changes
            </div>
          )}
          <div id="properties-panel" className={editLockedClass}>
            {selectedAsset ? (
              <div className="bg-paper p-3.5 rounded-xl border border-line space-y-3.5 text-ink">
                <h2 className="text-xs font-black uppercase tracking-widest text-ink">
                  {selectedAsset.type === 'bin'
                    ? 'Grain Bin Properties'
                    : selectedAsset.type === 'zone'
                    ? 'Zone Properties'
                    : selectedAsset.type === 'junction-box'
                    ? 'Junction Box Properties'
                    : selectedAsset.type === 'fan-control'
                    ? 'Fan Control Properties'
                    : 'Marker Properties'}
                </h2>

                <div>
                  <label className="text-[9px] uppercase font-bold text-ink-soft mb-1 block">Label / Name</label>
                  <input
                    type="text"
                    value={selectedAsset.name}
                    onChange={(e) => handleUpdateAssetProperty('name', e.target.value)}
                    className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-bold shadow-sm"
                  />
                </div>

                {selectedAsset.type === 'bin' && (
                  <div className="bg-line/60 rounded-xl p-4 border border-line/30 space-y-2 relative">
                    <div className="flex items-center justify-between">
                      <p className="text-[9px] font-black uppercase text-ink tracking-wider">
                        Model Number / Spec
                      </p>
                      {(selectedAsset as BinAsset).manufacturer && (
                        <span className="text-[9px] font-bold text-gold-dark bg-gold-light px-2 py-0.5 rounded-full border border-gold">
                          {(selectedAsset as BinAsset).manufacturer}
                        </span>
                      )}
                    </div>

                    <div className="relative">
                      <input
                        type="text"
                        value={propModelSearchText}
                        onChange={(e) => {
                          // Only track the in-progress text here — applying a
                          // spec on every keystroke means a transient
                          // substring match (e.g. typing "1500" on the way to
                          // "1500XL") silently overwrites the bin's real
                          // dimensions. Committing happens on blur/Enter, or
                          // immediately when a suggestion is explicitly
                          // clicked below.
                          setPropModelSearchText(e.target.value);
                          setIsPropModelSuggestionsOpen(true);
                        }}
                        onFocus={() => setIsPropModelSuggestionsOpen(true)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            handleApplyModelNumber(propModelSearchText);
                            setIsPropModelSuggestionsOpen(false);
                            (e.target as HTMLInputElement).blur();
                          }
                        }}
                        onBlur={() => {
                          handleApplyModelNumber(propModelSearchText);
                          setTimeout(() => setIsPropModelSuggestionsOpen(false), 200);
                        }}
                        placeholder="Type model"
                        className="w-full bg-surface border border-gold rounded-lg p-2.5 text-ink focus:ring-2 focus:ring-gold focus:border-gold outline-none text-sm font-bold shadow-sm"
                      />

                      {/* Suggestions Popover for Bin Property */}
                      {isPropModelSuggestionsOpen && propModelSearchText.trim().length > 0 && (
                        <div className="absolute top-full left-0 right-0 mt-1 bg-surface border border-gold/50 rounded-xl shadow-2xl z-50 max-h-64 overflow-y-auto divide-y divide-line p-1">
                          {propModelSuggestions.length > 0 ? (
                            propModelSuggestions.map((m) => (
                              <button
                                key={m.id}
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  setPropModelSearchText(m.modelNumber);
                                  handleApplyModelFromSpec(m);
                                  setIsPropModelSuggestionsOpen(false);
                                }}
                                className="w-full text-left p-2 hover:bg-gold/20 rounded-lg transition-colors flex items-center justify-between group cursor-pointer"
                              >
                                <div>
                                  <div className="flex items-center gap-1.5 font-bold text-xs text-gold group-hover:text-gold">
                                    <span className="text-ink-soft font-medium">{m.manufacturer}</span>
                                    <span className="text-gold bg-gold/20 px-1.5 py-0.5 rounded border border-gold/40">{m.modelNumber}</span>
                                  </div>
                                  <div className="text-[10px] text-ink-soft mt-0.5">
                                    {m.diameterFt}' dia × {m.eaveHeightFt}' eave ({m.category})
                                  </div>
                                </div>
                                <span className="text-[10px] font-bold text-gold bg-gold/20 group-hover:bg-gold group-hover:text-ink px-2 py-1 rounded-md transition-colors shrink-0">
                                  Select
                                </span>
                              </button>
                            ))
                          ) : (
                            <div className="p-3 text-center text-xs text-ink-soft italic">
                              No matching model in spec database
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {matchedModel ? (
                      <div className="bg-gold-light/90 rounded-lg p-2.5 border border-gold text-[10px] space-y-1 text-gold-dark shadow-sm">
                        <div className="flex items-center justify-between font-black text-gold-dark">
                          <span className="flex items-center gap-1">
                            <span className="text-gold-hover font-bold">✓</span>
                            <span>{matchedModel.manufacturer} {matchedModel.modelNumber}</span>
                          </span>
                          <span className="text-[9px] bg-gold-light px-1.5 py-0.5 rounded font-bold border border-gold">
                            Spec Adapted
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-ink font-medium pt-1">
                          <div>Diameter: <strong className="text-ink">{matchedModel.diameterFt}'</strong></div>
                          <div>Eave Ht: <strong className="text-ink">{matchedModel.eaveHeightFt}'</strong></div>
                          <div>Total Ht: <strong className="text-ink">{matchedModel.totalHeightFt}'</strong></div>
                          <div>Type: <strong className="text-ink">{matchedModel.category}</strong></div>
                          {matchedModel.capacityBushels > 0 && (
                            <div className="col-span-2 text-gold-dark font-bold">
                              Capacity: {matchedModel.capacityBushels.toLocaleString()} bu
                            </div>
                          )}
                        </div>
                      </div>
                    ) : (selectedAsset as BinAsset).modelNumber ? (
                      <p className="text-[10px] text-gold-dark/80 font-medium italic">
                        Custom model number set. Start typing above to search and adapt to a spec from library.
                      </p>
                    ) : null}
                  </div>
                )}

                {selectedAsset.type === 'bin' && (
                  <>
                    <div className="bg-line/60 rounded-xl p-4 border border-line/30 space-y-3">
                      <div className="flex items-center justify-between">
                        <p className="text-[9px] font-black uppercase text-ink tracking-wider">Dimensions</p>
                        {selectedAssetIds.length > 1 && (
                          <span className="text-[9px] font-bold text-gold">
                            Applies to all {selectedAssetIds.length} selected
                          </span>
                        )}
                      </div>
                      <div>
                        <label className="text-[9px] uppercase font-bold text-ink-soft mb-1 block">Diameter (ft)</label>
                        <input
                          type="number"
                          min="0.1"
                          step="0.1"
                          value={(selectedAsset as BinAsset).diameter}
                          onChange={(e) => handleUpdateAssetProperty('diameter', e.target.value)}
                          className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                        />
                      </div>
                      <div>
                        <label className="text-[9px] uppercase font-bold text-ink-soft mb-1 block">
                          Eave Height (ft)
                        </label>
                        <input
                          type="number"
                          min="0.1"
                          step="0.1"
                          value={(selectedAsset as BinAsset).eaveHeight}
                          onChange={(e) => handleUpdateAssetProperty('eaveHeight', e.target.value)}
                          className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                        />
                      </div>
                      <div>
                        <label className="text-[9px] uppercase font-bold text-ink-soft mb-1 block">
                          Total Height (ft)
                        </label>
                        <input
                          type="number"
                          min="0.1"
                          step="0.1"
                          value={(selectedAsset as BinAsset).totalHeight}
                          onChange={(e) => handleUpdateAssetProperty('totalHeight', e.target.value)}
                          className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                        />
                      </div>
                      <div className="pt-3 border-t border-line/70 space-y-2">
                        <label className="text-[10px] uppercase font-bold text-ink-soft tracking-wider">
                          Bottom Style
                        </label>
                        <div className="grid grid-cols-2 gap-1 p-1 bg-paper/90 border border-line/80 rounded-xl shadow-inner">
                          <button
                            type="button"
                            onClick={() => handleUpdateAssetProperty('isHopper', false)}
                            className={`py-2 px-3 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                              !(selectedAsset as BinAsset).isHopper
                                ? 'bg-gold text-ink font-black shadow-md border border-gold'
                                : 'text-ink-soft hover:text-ink hover:bg-line/50'
                            }`}
                          >
                            Flat Bottom
                          </button>
                          <button
                            type="button"
                            onClick={() => handleUpdateAssetProperty('isHopper', true)}
                            className={`py-2 px-3 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                              (selectedAsset as BinAsset).isHopper
                                ? 'bg-gold text-ink font-black shadow-md border border-gold'
                                : 'text-ink-soft hover:text-ink hover:bg-line/50'
                            }`}
                          >
                            Hopper Bottom
                          </button>
                        </div>
                        {(selectedAsset as BinAsset).isHopper && (
                          <div className="pt-1.5 space-y-1 bg-gold/10 p-2.5 rounded-xl border border-gold/20">
                            <label className="text-[10px] uppercase font-black text-gold-dark block tracking-wider">
                              Hopper Cone Height (ft)
                            </label>
                            <div className="relative flex items-center">
                              <input
                                type="number"
                                value={(selectedAsset as BinAsset).hopperConeHeight || '8'}
                                onChange={(e) => handleUpdateAssetProperty('hopperConeHeight', e.target.value)}
                                className="w-full bg-surface border border-gold rounded-lg p-2 text-gold-dark font-bold focus:ring-2 focus:ring-gold focus:border-gold outline-none text-sm pr-8 shadow-sm"
                                placeholder="8"
                              />
                              <span className="absolute right-3 text-xs font-bold text-gold-dark pointer-events-none">ft</span>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="pt-3 border-t border-line/70 space-y-2">
                        <div className="flex items-center justify-between">
                          <p className="text-[9px] font-black uppercase text-ink tracking-wider">Cable Lengths</p>
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateAssetProperty('hasCables', !((selectedAsset as BinAsset).hasCables !== false))
                            }
                            aria-pressed={(selectedAsset as BinAsset).hasCables !== false}
                            aria-label="Toggle whether this bin has cables"
                            title={
                              (selectedAsset as BinAsset).hasCables !== false
                                ? 'Has cables - click to mark as no cables'
                                : 'No cables - click to mark as having cables'
                            }
                            className={`relative w-9 h-5 rounded-full transition-colors cursor-pointer shrink-0 ${
                              (selectedAsset as BinAsset).hasCables !== false ? 'bg-gold' : 'bg-line'
                            }`}
                          >
                            <span
                              className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                                (selectedAsset as BinAsset).hasCables !== false ? 'translate-x-4' : 'translate-x-0'
                              }`}
                            />
                          </button>
                        </div>
                        {(selectedAsset as BinAsset).hasCables === false ? (
                          <p className="text-[10px] text-ink-soft italic">No cables on this bin.</p>
                        ) : (
                          <>
                            <div className="flex justify-between items-center">
                              <span className="text-[10px] text-ink-soft font-medium">Center Cable:</span>
                              <span id="prop-center-cable" className="text-xs font-black text-gold-dark">
                                {(selectedAsset as BinAsset).centerCable
                                   ? (selectedAsset as BinAsset).centerCable + "'"
                                  : '—'}
                              </span>
                            </div>
                            <div className="flex justify-between items-center">
                              <span className="text-[10px] text-ink-soft font-medium">Radius Cable:</span>
                              <span id="prop-radius-cable" className="text-xs font-black text-gold-dark">
                                {(selectedAsset as BinAsset).radiusCable
                                  ? (selectedAsset as BinAsset).radiusCable + "'"
                                  : '—'}
                              </span>
                            </div>
                          </>
                        )}
                      </div>
                    </div>

                    {(selectedAsset as BinAsset).hasCables !== false && (
                      <button
                        onClick={() => onSelectBinInEstimator(selectedAsset.id)}
                        className="w-full py-2.5 bg-gold hover:bg-gold text-ink rounded-xl font-black text-[9px] uppercase flex items-center justify-center gap-1 transition-all shadow-lg shadow-gold/15 cursor-pointer"
                      >
                        Design Cables
                      </button>
                    )}
                  </>
                )}

                {selectedAsset.type === 'zone' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[10px] uppercase font-bold text-ink-soft mb-1.5 block">Width (ft)</label>
                      <input
                        type="number"
                        value={(selectedAsset as ZoneAsset).width}
                        onChange={(e) => handleUpdateAssetProperty('width', e.target.value)}
                        className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] uppercase font-bold text-ink-soft mb-1.5 block">Height (ft)</label>
                      <input
                        type="number"
                        value={(selectedAsset as ZoneAsset).height}
                        onChange={(e) => handleUpdateAssetProperty('height', e.target.value)}
                        className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                      />
                    </div>
                  </div>
                )}

                {selectedAsset.type !== 'bin' && selectedAsset.type !== 'zone' && (
                  <div>
                    <label className="text-[10px] uppercase font-bold text-ink-soft mb-1.5 block">Marker Size</label>
                    <input
                      type="number"
                      value={(selectedAsset as MarkerAsset).diameter}
                      onChange={(e) => handleUpdateAssetProperty('diameter', e.target.value)}
                      className="w-full bg-paper border border-line rounded-lg p-2.5 text-ink focus:border-gold outline-none text-sm font-semibold"
                    />
                  </div>
                )}

                <div>
                  <label className="text-[9px] uppercase font-bold text-ink-soft mb-1 block">Notes</label>
                  <textarea
                    rows={6}
                    value={selectedAsset.notes}
                    onChange={(e) => handleUpdateAssetProperty('notes', e.target.value)}
                    className="w-full bg-paper border border-line rounded-lg p-2 text-ink focus:border-gold outline-none text-xs resize-y min-h-[120px] font-semibold"
                  ></textarea>
                </div>
                <button
                  onClick={handleDeleteAsset}
                  className="w-full py-2 bg-red-100 text-red-600 border border-red-200 rounded-lg hover:bg-red-200 text-xs font-bold transition-colors cursor-pointer flex items-center justify-center gap-1.5 shadow-sm"
                >
                  <Trash2 size={12} />
                  Remove Unit
                </button>
              </div>
            ) : (
              <div className="p-8 rounded-2xl border border-dashed border-line text-center text-ink-soft bg-paper">
                <p className="text-xs font-medium uppercase tracking-wider leading-relaxed text-ink-soft">
                  Select item to configure
                  <br />
                  <span className={snapToGrid ? 'text-gold-hover font-bold' : 'text-ink-soft'}>
                    {snapToGrid ? 'Auto-snap active' : 'Snapping disabled'}
                  </span>
                </p>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Planner Workspace Canvas */}
      <div ref={containerRef} className="flex-grow relative bg-surface overflow-hidden h-full">
        <canvas
          ref={canvasRef}
          width={dimensions.width}
          height={dimensions.height}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => {
            handleMouseUp();
            setHoveredBin(null);
            setHoverPos(null);
          }}
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
        />

        {/* Hover Information Tooltip */}
        {hoveredBin && hoverPos && (() => {
          let posX = hoverPos.x + 16;
          let posY = hoverPos.y + 16;
          if (posX + 256 > dimensions.width) {
            posX = hoverPos.x - 272;
          }
          if (posY + 220 > dimensions.height) {
            posY = Math.max(10, dimensions.height - 240);
          }
          return (
            <div
              className="absolute z-50 pointer-events-none bg-surface/95 backdrop-blur-md border border-line rounded-xl p-3 shadow-2xl text-ink text-xs w-64 select-none animate-fade-in"
              style={{
                left: posX,
                top: posY,
              }}
            >
              {hoveredBin.type === 'bin' && (
                <>
                  <div className="flex items-center justify-between border-b border-line pb-1.5 mb-2">
                    <span className="font-extrabold tracking-wide text-gold text-sm">{hoveredBin.name || 'Unnamed Bin'}</span>
                    <span className="text-[10px] bg-surface text-ink-soft px-2 py-0.5 rounded font-mono uppercase tracking-wider">Grain Bin</span>
                  </div>
                  
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                    {hoveredBin.modelNumber && (
                      <div className="flex items-center justify-between col-span-2 border-b border-line pb-1 mb-1 text-gold font-bold">
                        <span className="text-ink-soft font-semibold">Model #:</span>
                        <span className="truncate ml-1">{hoveredBin.manufacturer ? `${hoveredBin.manufacturer} ` : ''}{hoveredBin.modelNumber}</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Diameter:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.diameter ? `${hoveredBin.diameter}'` : '-'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Rings:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.rings || '-'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Eave Ht:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.eaveHeight ? `${hoveredBin.eaveHeight}'` : '-'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Total Ht:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.totalHeight ? `${hoveredBin.totalHeight}'` : '-'}</span>
                    </div>
                    <div className="flex items-center justify-between col-span-2 border-t border-line pt-1 mt-1">
                      <span className="text-ink-soft font-semibold">Center Cable:</span>
                      <span className="font-mono text-gold/90 font-bold">{hoveredBin.centerCable ? `${hoveredBin.centerCable}'` : '-'}</span>
                    </div>
                    <div className="flex items-center justify-between col-span-2">
                      <span className="text-ink-soft font-semibold">Radius Cable:</span>
                      <span className="font-mono text-gold/90 font-bold">{hoveredBin.radiusCable ? `${hoveredBin.radiusCable}'` : '-'}</span>
                    </div>
                    {hoveredBin.floorThick && hoveredBin.floorThick !== '0' && (
                      <div className="flex items-center justify-between col-span-2">
                        <span className="text-ink-soft font-semibold">Floor Thick:</span>
                        <span className="font-mono text-ink-soft font-bold">{hoveredBin.floorThick}"</span>
                      </div>
                    )}
                  </div>

                  {hoveredBin.notes && (
                    <div className="mt-2 pt-1.5 border-t border-line text-[10px] text-ink-soft italic break-words leading-relaxed">
                      {hoveredBin.notes}
                    </div>
                  )}
                </>
              )}

              {hoveredBin.type === 'zone' && (
                <>
                  <div className="flex items-center justify-between border-b border-line pb-1.5 mb-2">
                    <span className="font-extrabold tracking-wide text-gold text-sm">{hoveredBin.name || 'Zone'}</span>
                    <span className="text-[10px] bg-surface text-ink-soft px-2 py-0.5 rounded font-mono uppercase tracking-wider">Zone</span>
                  </div>
                  
                  <div className="grid grid-cols-1 gap-y-1 text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Width:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.width ? `${hoveredBin.width}'` : '-'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Height:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.height ? `${hoveredBin.height}'` : '-'}</span>
                    </div>
                  </div>

                  {hoveredBin.notes && (
                    <div className="mt-2 pt-1.5 border-t border-line text-[10px] text-ink-soft italic break-words leading-relaxed">
                      {hoveredBin.notes}
                    </div>
                  )}
                </>
              )}

              {hoveredBin.type !== 'bin' && hoveredBin.type !== 'zone' && (
                <>
                  <div className="flex items-center justify-between border-b border-line pb-1.5 mb-2">
                    <span className="font-extrabold tracking-wide text-gold text-sm">{hoveredBin.name || 'Marker'}</span>
                    <span className="text-[10px] bg-surface text-ink-soft px-2 py-0.5 rounded font-mono uppercase tracking-wider">
                      {hoveredBin.type === 'chester-x' ? 'Chester-X' : hoveredBin.type === 'chester-x1' ? 'Chester-X1' : hoveredBin.type === 'junction-box' ? 'J-Box' : hoveredBin.type === 'fan-control' ? 'Fan Ctrl' : 'Marker'}
                    </span>
                  </div>
                  
                  <div className="grid grid-cols-1 gap-y-1 text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="text-ink-soft font-semibold">Size:</span>
                      <span className="font-mono text-ink-soft font-bold">{hoveredBin.diameter ? `${hoveredBin.diameter}'` : '-'}</span>
                    </div>
                  </div>

                  {hoveredBin.notes && (
                    <div className="mt-2 pt-1.5 border-t border-line text-[10px] text-ink-soft italic break-words leading-relaxed">
                      {hoveredBin.notes}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })()}

        {/* Unified Top Toolbar: yard/location/scale on the left, every tool
            as a hover-labeled icon button in the center, contextual
            wiring/selection status on the right. */}
        <div className="absolute top-0 left-0 right-0 z-20 bg-surface/95 backdrop-blur-md border-b border-line shadow-md px-3 py-2 flex items-center justify-between gap-3 flex-wrap">
          {/* Left: Yard switcher, location, scale */}
          <div className="flex items-center gap-2 shrink-0 min-w-0">
            <div className="flex items-center gap-1.5 bg-paper/70 rounded-lg pl-2 pr-1.5 py-1 border border-line shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-gold animate-pulse shrink-0" />
              <select
                value={project.activeYardId || ''}
                onChange={(e) => {
                  const val = parseInt(e.target.value);
                  onUpdateProject((prev) => ({ ...prev, activeYardId: val }));
                  onSelectAsset(null);
                }}
                title="Switch active yard"
                className="bg-transparent text-xs font-black text-ink outline-none cursor-pointer max-w-[130px]"
              >
                {project.yards.map((yard) => (
                  <option key={yard.id} value={yard.id} className="bg-surface text-ink">
                    {yard.name}
                  </option>
                ))}
              </select>
            </div>

            {activeYard?.location && (
              <div
                className="hidden md:flex items-center gap-1.5 text-[10px] font-bold text-ink-soft uppercase tracking-wider min-w-0 max-w-[180px]"
                title={activeYard.location}
              >
                <MapPin size={11} className="text-gold shrink-0" />
                <span className="truncate">{activeYard.location}</span>
              </div>
            )}

            <span
              id="scale-indicator"
              className="hidden sm:inline text-[10px] font-bold text-ink-soft uppercase tracking-widest shrink-0"
            >
              {Math.round(view.scale * 100)}%
            </span>
          </div>

          {/* Center: tool icons, each with a hover tooltip */}
          <div className="flex items-center gap-1 flex-wrap justify-center">
            <div className="relative group">
              <button
                onClick={onUndo}
                disabled={!canUndo}
                aria-label="Undo"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  canUndo
                    ? 'border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-ink-soft cursor-pointer'
                    : 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                }`}
              >
                <Undo2 size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {canUndo ? 'Undo (Cmd/Ctrl+Z)' : 'Nothing to undo'}
              </span>
            </div>
            <div className="relative group">
              <button
                onClick={onRedo}
                disabled={!canRedo}
                aria-label="Redo"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  canRedo
                    ? 'border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-ink-soft cursor-pointer'
                    : 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                }`}
              >
                <Redo2 size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {canRedo ? 'Redo (Cmd/Ctrl+Shift+Z)' : 'Nothing to redo'}
              </span>
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className="relative group">
              <button
                onClick={() => setEditMode((prev) => !prev)}
                aria-label="Toggle Edit Mode"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  editMode
                    ? 'bg-red-500/15 border-red-500/40 text-red-400 hover:bg-red-500/25'
                    : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/20'
                }`}
              >
                {editMode ? <Unlock size={14} /> : <Lock size={14} />}
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {editMode ? 'Edit Mode: ON — click to lock layout' : 'Edit Mode: OFF — click to unlock editing'}
              </span>
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className="relative group">
              <button
                onClick={() => setSelectionMode('select')}
                aria-label="Select tool"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  selectionMode === 'select'
                    ? 'border-gold bg-gold/20 text-gold'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-ink-soft'
                }`}
              >
                <MousePointer2 size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Select &amp; Drag (Shift+Click or drag a box to multi-select)
              </span>
            </div>
            <div className="relative group">
              <button
                onClick={() => setSelectionMode('pan')}
                aria-label="Pan tool"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  selectionMode === 'pan'
                    ? 'border-gold bg-gold/20 text-gold'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/5 text-ink-soft'
                }`}
              >
                <Hand size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Pan Canvas (click and drag background)
              </span>
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleAlignAssets('left')}
                disabled={selectedAssetIds.length < 2}
                aria-label="Align Left"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  selectedAssetIds.length < 2
                    ? 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold cursor-pointer'
                }`}
              >
                <AlignHorizontalJustifyStart size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {selectedAssetIds.length >= 2 ? `Align ${selectedAssetIds.length} selected to their left edge` : 'Select 2+ assets to align left'}
              </span>
            </div>
            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleAlignAssets('center')}
                disabled={selectedAssetIds.length < 2}
                aria-label="Align Center"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  selectedAssetIds.length < 2
                    ? 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold cursor-pointer'
                }`}
              >
                <AlignHorizontalJustifyCenter size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {selectedAssetIds.length >= 2 ? `Align ${selectedAssetIds.length} selected to their center` : 'Select 2+ assets to align center'}
              </span>
            </div>
            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleAlignAssets('right')}
                disabled={selectedAssetIds.length < 2}
                aria-label="Align Right"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  selectedAssetIds.length < 2
                    ? 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold cursor-pointer'
                }`}
              >
                <AlignHorizontalJustifyEnd size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {selectedAssetIds.length >= 2 ? `Align ${selectedAssetIds.length} selected to their right edge` : 'Select 2+ assets to align right'}
              </span>
            </div>
            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleAlignAssets('top')}
                disabled={selectedAssetIds.length < 2}
                aria-label="Align Top"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  selectedAssetIds.length < 2
                    ? 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold cursor-pointer'
                }`}
              >
                <AlignVerticalJustifyStart size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {selectedAssetIds.length >= 2 ? `Align ${selectedAssetIds.length} selected to their top edge` : 'Select 2+ assets to align top'}
              </span>
            </div>
            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleAlignAssets('bottom')}
                disabled={selectedAssetIds.length < 2}
                aria-label="Align Bottom"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all ${
                  selectedAssetIds.length < 2
                    ? 'border-line bg-surface text-ink-soft/40 cursor-not-allowed'
                    : 'border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold cursor-pointer'
                }`}
              >
                <AlignVerticalJustifyEnd size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                {selectedAssetIds.length >= 2 ? `Align ${selectedAssetIds.length} selected to their bottom edge` : 'Select 2+ assets to align bottom'}
              </span>
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleDistributeAssets('horizontal')}
                aria-label="Distribute Horizontally"
                className="w-8 h-8 rounded-lg border border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold flex items-center justify-center transition-all cursor-pointer"
              >
                <MoveHorizontal size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Distribute {selectedAssetIds.length >= 2 ? `${selectedAssetIds.length} selected` : 'all bins'} evenly horizontally
              </span>
            </div>
            <div className={`relative group ${editLockedClass}`}>
              <button
                onClick={() => handleDistributeAssets('vertical')}
                aria-label="Distribute Vertically"
                className="w-8 h-8 rounded-lg border border-line bg-surface hover:border-gold/50 hover:bg-gold/10 text-ink-soft hover:text-gold flex items-center justify-center transition-all cursor-pointer"
              >
                <MoveVertical size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Distribute {selectedAssetIds.length >= 2 ? `${selectedAssetIds.length} selected` : 'all bins'} evenly vertically
              </span>
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className="relative group">
              <button
                onClick={() => setSnapToGrid(!snapToGrid)}
                aria-label="Toggle Grid Snap"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  snapToGrid
                    ? 'bg-gold/10 border-gold/30 text-gold hover:bg-gold/20'
                    : 'bg-surface border-line text-ink-soft hover:bg-surface'
                }`}
              >
                <Grid3x3 size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Grid Snap: {snapToGrid ? 'ON' : 'OFF'}
              </span>
            </div>
            <div className="relative group">
              <button
                onClick={() => setSnapToObject(!snapToObject)}
                aria-label="Toggle Object Snap"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  snapToObject
                    ? 'bg-gold/10 border-gold/30 text-gold hover:bg-gold/20'
                    : 'bg-surface border-line text-ink-soft hover:bg-surface'
                }`}
              >
                <Magnet size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Object Snap: {snapToObject ? 'ON' : 'OFF'}
              </span>
            </div>

            <div className="relative group">
              <button
                onClick={() => setShowWireSettings((prev) => !prev)}
                aria-label="Wire Thickness"
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-all cursor-pointer ${
                  showWireSettings
                    ? 'bg-gold/10 border-gold/30 text-gold hover:bg-gold/20'
                    : 'bg-surface border-line text-ink-soft hover:bg-surface'
                }`}
              >
                <Settings size={14} />
              </button>
              {!showWireSettings && (
                <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                  Wire Thickness
                </span>
              )}

              {showWireSettings && (
                <div
                  className="absolute top-full right-0 mt-2 bg-surface border border-line rounded-xl shadow-lg p-4 w-56 z-30"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[10px] font-black uppercase text-ink-soft tracking-wider">
                      Wire Thickness
                    </span>
                    <span className="text-xs font-bold text-ink font-mono">{wireThickness.toFixed(1)}px</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={6}
                    step={0.5}
                    value={wireThickness}
                    onChange={(e) => setWireThickness(parseFloat(e.target.value))}
                    className="w-full accent-gold cursor-pointer"
                  />
                  <div className="flex justify-between text-[9px] text-ink-soft font-bold uppercase mt-1">
                    <span>Thin</span>
                    <span>Thick</span>
                  </div>
                </div>
              )}
            </div>

            <div className="w-px h-5 bg-line mx-1" />

            <div className="relative group">
              <button
                onClick={resetView}
                aria-label="Reset View"
                className="w-8 h-8 rounded-lg border border-line bg-surface hover:bg-surface text-ink-soft flex items-center justify-center transition-all cursor-pointer"
              >
                <RefreshCw size={14} />
              </button>
              <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-full mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-150 bg-ink text-paper text-[10px] font-bold px-2 py-1 rounded-md whitespace-nowrap z-30 shadow-lg">
                Reset View
              </span>
            </div>
          </div>

          {/* Right: contextual status (wiring mode / cable hint / selection count) */}
          <div className="flex items-center gap-2 shrink-0">
            {selectedAssetIds.length >= 2 && (
              <span className="text-[10px] font-extrabold text-gold bg-gold/10 border border-gold/30 px-2 py-1 rounded-lg uppercase tracking-wider">
                {selectedAssetIds.length} Selected
              </span>
            )}
            {wiringState?.active ? (
              <div className="flex items-center gap-2 bg-purple-950/85 px-3 py-1.5 rounded-lg border border-purple-500/30 animate-pulse">
                <Zap size={12} className="text-purple-400 shrink-0" />
                <span className="text-[10px] font-black text-purple-300 uppercase tracking-wider">
                  {wiringState.fromAssetId === null
                    ? 'Click a unit to START wiring'
                    : 'Click destination to CONNECT'}
                </span>
                <button
                  onClick={() => setWiringState(null)}
                  className="hover:bg-purple-900 text-purple-300 rounded px-1.5 py-0.5 text-[9px] font-black border border-purple-400/30 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <span className="hidden lg:inline text-[10px] font-bold text-gold uppercase tracking-widest">
                Click Bin to Design Cables
              </span>
            )}
          </div>
        </div>

        {/* Create Wire Connection Label Overlay */}
        {wiringState?.active && wiringState.showLabelInput && wiringState.fromAssetId !== null && wiringState.toAssetId !== null && (
          <div className="absolute inset-0 bg-ink/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
            <div className="bg-surface border border-line rounded-2xl max-w-sm w-full p-6 shadow-2xl animate-fade-in text-ink">
              <div className="flex items-center gap-2.5 mb-4 border-b border-line pb-3">
                <span className="text-xl">⚡</span>
                <div>
                  <h3 className="font-extrabold text-sm tracking-wide text-purple-400">Select Wire Connection Type</h3>
                  <p className="text-[10px] text-ink-soft font-medium">Choose a connection standard for this wire path</p>
                </div>
              </div>

              <div className="space-y-3.5">
                <button
                  onClick={() => handleSaveWire('cat5')}
                  className="w-full bg-blue-950/45 border border-blue-500/40 hover:border-blue-400 hover:bg-blue-950/60 p-4 rounded-xl text-left transition-all group flex items-start gap-3 cursor-pointer"
                >
                  <span className="text-lg text-blue-400 select-none pt-0.5">🔹</span>
                  <div>
                    <h4 className="font-bold text-xs text-blue-300 group-hover:text-blue-200">Cat5 Bin Wire</h4>
                    <p className="text-[10px] text-ink-soft font-medium mt-0.5">Standard blue signal & power cable for bin nodes</p>
                  </div>
                </button>

                <button
                  onClick={() => handleSaveWire('female-link')}
                  className="w-full bg-rose-950/45 border border-rose-500/40 hover:border-rose-400 hover:bg-rose-950/60 p-4 rounded-xl text-left transition-all group flex items-start gap-3 cursor-pointer"
                >
                  <span className="text-lg text-rose-400 select-none pt-0.5">🔸</span>
                  <div>
                    <h4 className="font-bold text-xs text-rose-300 group-hover:text-rose-200">Female Link Cable</h4>
                    <p className="text-[10px] text-ink-soft font-medium mt-0.5 font-sans">Special pink/rose interconnect line</p>
                  </div>
                </button>

                <div className="flex items-center justify-between text-[10px] text-ink-soft font-mono bg-surface/50 p-2 rounded-lg border border-line">
                  <span>From: {activeYard.bins.find((b) => b.id === wiringState.fromAssetId)?.name || 'Unit A'}</span>
                  <span>To: {activeYard.bins.find((b) => b.id === wiringState.toAssetId)?.name || 'Unit B'}</span>
                </div>

                <div className="flex pt-2">
                  <button
                    onClick={() => setWiringState(null)}
                    className="w-full bg-surface hover:bg-surface text-ink-soft border border-line py-2 rounded-lg text-xs font-bold transition-all cursor-pointer"
                  >
                    Cancel Connection
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
};

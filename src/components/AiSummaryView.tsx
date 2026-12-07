/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Project, BinAsset, AiSummaryMessage, BinMaterialRequest } from '../types';
import {
  parseSensorRequest,
  computeMaterialsForBin,
  aggregateMaterials,
  MaterialsBreakdown,
} from '../utils/materialsCalculator';
import { Bot, Send, AlertTriangle, Boxes, KeyRound, ChevronDown, ChevronUp, Check } from 'lucide-react';
import { getStoredGeminiKey, setStoredGeminiKey, parseSensorRequestWithGemini, GeminiRequestError } from '../utils/geminiClient';

interface AiSummaryViewProps {
  project: Project;
  onUpdateProject: (updater: (prev: Project) => Project) => void;
}

interface BinWithYard {
  bin: BinAsset;
  yardName: string;
}

function genMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatMaterialsReply(binLabel: string, m: MaterialsBreakdown): string {
  const lines: string[] = [];
  lines.push(`Materials for "${binLabel}":`);
  if (m.temperatureCount > 0) {
    lines.push(
      `- Temperature (Radius position): ${m.temperatureCount} x 25ft Link Cable` +
        (m.brackets2Rib > 0 ? `, ${m.brackets2Rib} x 2-Rib Roof Bracket` : '') +
        (m.brackets4Rib > 0 ? `, ${m.brackets4Rib} x 4-Rib Roof Bracket` : '')
    );
  }
  if (m.moistureCount > 0) {
    lines.push(`- Moisture (Center position): ${m.moistureCount} x 5ft Link Cable`);
  }
  if (m.junctionBoxes > 0) {
    lines.push(`- Junction Box: ${m.junctionBoxes}`);
  }
  if (m.warning) {
    lines.push(`⚠ ${m.warning}`);
  }
  lines.push(
    `\n(Assuming Temperature = Radius-position cables, Moisture = Center-position cable - let me know if that's not right.)`
  );
  return lines.join('\n');
}

export const AiSummaryView: React.FC<AiSummaryViewProps> = ({ project, onUpdateProject }) => {
  const binsWithYard: BinWithYard[] = useMemo(() => {
    const out: BinWithYard[] = [];
    for (const yard of project.yards) {
      for (const asset of yard.bins) {
        if (asset.type === 'bin') out.push({ bin: asset as BinAsset, yardName: yard.name });
      }
    }
    return out;
  }, [project.yards]);

  const [selectedBinId, setSelectedBinId] = useState<number | null>(binsWithYard[0]?.bin.id ?? null);
  const [inputText, setInputText] = useState('');
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedBinId === null && binsWithYard.length > 0) {
      setSelectedBinId(binsWithYard[0].bin.id);
    }
  }, [binsWithYard, selectedBinId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [project.aiSummary?.messages?.length]);

  const messages: AiSummaryMessage[] = project.aiSummary?.messages ?? [];
  const requests: BinMaterialRequest[] = project.aiSummary?.requests ?? [];
  const [isSending, setIsSending] = useState(false);

  // This app is deployed as a static site (no backend), so the only way to
  // get flexible, any-phrasing parsing is a key the user pastes in and that
  // this browser calls Gemini with directly. Settings panel below manages it.
  const [geminiKey, setGeminiKey] = useState('');
  const [geminiKeyDraft, setGeminiKeyDraft] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [keySavedFlash, setKeySavedFlash] = useState(false);

  useEffect(() => {
    const stored = getStoredGeminiKey();
    setGeminiKey(stored);
    setGeminiKeyDraft(stored);
  }, []);

  const handleSaveKey = () => {
    setStoredGeminiKey(geminiKeyDraft.trim());
    setGeminiKey(geminiKeyDraft.trim());
    setKeySavedFlash(true);
    setTimeout(() => setKeySavedFlash(false), 1500);
  };

  const handleClearKey = () => {
    setStoredGeminiKey('');
    setGeminiKey('');
    setGeminiKeyDraft('');
  };

  // Tries, in order: (1) Gemini directly from this browser, using a key the
  // user pasted into Settings below - this is what actually runs on a static
  // GitHub Pages deployment; (2) a server-side Claude endpoint, for anyone
  // running this app with a real Node backend instead; (3) a local
  // keyword parser, so the chat still works with nothing configured at all.
  const resolveSensorRequest = async (text: string): Promise<{ temperatureCount: number; moistureCount: number } | null | 'gemini_error'> => {
    if (geminiKey) {
      try {
        return await parseSensorRequestWithGemini(geminiKey, text);
      } catch (err) {
        if (err instanceof GeminiRequestError) return 'gemini_error';
      }
    }

    try {
      const res = await fetch('/api/ai-summary/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.recognized) {
          return { temperatureCount: data.temperatureCount, moistureCount: data.moistureCount };
        }
        if (data.success && !data.recognized) {
          return null;
        }
      }
    } catch {
      // no backend on this deployment (e.g. GitHub Pages) - fall through
    }
    return parseSensorRequest(text);
  };

  const handleSend = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || isSending) return;
    setIsSending(true);
    setInputText('');

    const userMsg: AiSummaryMessage = { id: genMessageId(), role: 'user', text: trimmed, timestamp: new Date().toISOString() };
    let replyText: string;
    let newRequests = requests;

    const bin = binsWithYard.find((b) => b.bin.id === selectedBinId)?.bin;
    const parsed = await resolveSensorRequest(trimmed);

    if (!bin) {
      replyText = 'Please add a grain bin to this project first, then select it above.';
    } else if (parsed === 'gemini_error') {
      replyText = "Your Gemini key didn't work for that request (check it's valid and has quota). Try again, or clear it in Settings to use the simpler local parser instead.";
    } else if (!parsed) {
      replyText = `I couldn't find a temperature or moisture count in that message. Try something like "3 temperature, 1 moisture".`;
    } else {
      const entry: BinMaterialRequest = {
        binId: bin.id,
        temperatureCount: parsed.temperatureCount,
        moistureCount: parsed.moistureCount,
        updatedAt: new Date().toISOString(),
      };
      const idx = requests.findIndex((r) => r.binId === bin.id);
      newRequests = idx >= 0 ? requests.map((r, i) => (i === idx ? entry : r)) : [...requests, entry];
      const materials = computeMaterialsForBin(bin, parsed.temperatureCount, parsed.moistureCount);
      replyText = formatMaterialsReply(bin.name || `Bin ${bin.id}`, materials);
    }

    const assistantMsg: AiSummaryMessage = {
      id: genMessageId(),
      role: 'assistant',
      text: replyText,
      timestamp: new Date().toISOString(),
    };

    onUpdateProject((prev) => ({
      ...prev,
      aiSummary: {
        messages: [...(prev.aiSummary?.messages ?? []), userMsg, assistantMsg],
        requests: newRequests,
      },
    }));
    setIsSending(false);
  };

  const totals = useMemo(() => {
    const breakdowns = requests
      .map((r) => {
        const bin = binsWithYard.find((b) => b.bin.id === r.binId)?.bin;
        if (!bin) return null;
        return computeMaterialsForBin(bin, r.temperatureCount, r.moistureCount);
      })
      .filter((b): b is MaterialsBreakdown => b !== null);
    return { breakdowns, totals: aggregateMaterials(breakdowns) };
  }, [requests, binsWithYard]);

  return (
    <div id="view-ai-summary" className="flex-1 flex flex-col md:flex-row p-4 md:p-8 overflow-hidden gap-6 md:gap-8 h-full custom-scrollbar">
      {/* Left column: bin inventory + project totals */}
      <div className="w-full md:w-[340px] shrink-0 flex flex-col gap-6 overflow-y-auto custom-scrollbar">
        <div className="bg-surface rounded-2xl border border-line p-5">
          <h3 className="text-sm font-bold uppercase tracking-wider text-ink mb-1">{project.customer.name || project.name}</h3>
          <p className="text-[10px] text-ink-soft font-semibold uppercase tracking-wider mb-4">
            {binsWithYard.length} Grain Bin{binsWithYard.length === 1 ? '' : 's'} in Project
          </p>
          <div className="space-y-2">
            {binsWithYard.length === 0 && (
              <p className="text-xs text-ink-soft italic">No bins added yet. Add bins in the Site Planner first.</p>
            )}
            {binsWithYard.map(({ bin, yardName }) => (
              <div key={bin.id} className="flex items-center justify-between bg-paper border border-line rounded-lg px-3 py-2 text-xs">
                <div>
                  <div className="font-bold text-ink">{bin.name || `Bin ${bin.id}`}</div>
                  <div className="text-ink-soft text-[10px]">
                    {yardName} • {bin.diameter}' dia
                  </div>
                </div>
                <div className="text-right text-[10px] text-ink-soft">
                  <div>R: {bin.radiusCable || '—'}'</div>
                  <div>C: {bin.centerCable || '—'}'</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-surface rounded-2xl border border-line p-5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-ink mb-3 flex items-center gap-1.5">
            <Boxes size={13} className="text-gold" />
            Project Materials Totals
          </h3>
          {requests.length === 0 ? (
            <p className="text-xs text-ink-soft italic">Ask about a bin in the chat to build this list.</p>
          ) : (
            <div className="space-y-1.5 text-xs text-ink-soft font-semibold">
              <div className="flex justify-between">
                <span>25ft Link Cable (Radius)</span>
                <span className="text-ink font-mono font-bold">{totals.totals.linkCables25ft}</span>
              </div>
              <div className="flex justify-between">
                <span>5ft Link Cable (Center)</span>
                <span className="text-ink font-mono font-bold">{totals.totals.linkCables5ft}</span>
              </div>
              <div className="flex justify-between">
                <span>2-Rib Roof Bracket</span>
                <span className="text-ink font-mono font-bold">{totals.totals.brackets2Rib}</span>
              </div>
              <div className="flex justify-between">
                <span>4-Rib Roof Bracket</span>
                <span className="text-ink font-mono font-bold">{totals.totals.brackets4Rib}</span>
              </div>
              <div className="flex justify-between border-t border-line pt-1.5 mt-1.5">
                <span>Junction Boxes</span>
                <span className="text-ink font-mono font-bold">{totals.totals.junctionBoxes}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right column: chat */}
      <div className="flex-1 flex flex-col bg-surface rounded-2xl border border-line overflow-hidden min-h-0">
        <div className="shrink-0 border-b border-line">
          <button
            onClick={() => setShowSettings((v) => !v)}
            className="w-full px-5 py-3.5 flex items-center justify-between gap-2 cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <Bot size={15} className="text-gold" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-ink">AI Materials Chat</h3>
              <span
                className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded ${
                  geminiKey ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-paper text-ink-soft border border-line'
                }`}
              >
                {geminiKey ? 'Gemini key active' : 'No key set'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-ink-soft">
              <KeyRound size={13} />
              <span className="text-[10px] font-bold uppercase">API Key</span>
              {showSettings ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </div>
          </button>
          {showSettings && (
            <div className="px-5 pb-4 space-y-2">
              <p className="text-[10px] text-ink-soft">
                This app has no server, so smarter parsing of any phrasing runs Gemini directly from your
                browser using your own key - it's saved only in this browser (localStorage), never sent
                anywhere else.{' '}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="text-gold underline"
                >
                  Get a free key
                </a>
                .
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={geminiKeyDraft}
                  onChange={(e) => setGeminiKeyDraft(e.target.value)}
                  placeholder="Paste your Gemini API key"
                  className="flex-1 px-2.5 py-1.5 bg-paper border border-line rounded-lg text-xs text-ink outline-none focus:border-gold focus:ring-1 focus:ring-gold"
                />
                <button
                  onClick={handleSaveKey}
                  className="px-3 py-1.5 bg-gold hover:bg-gold-hover text-ink rounded-lg text-[10px] font-bold uppercase cursor-pointer transition-colors shrink-0 flex items-center gap-1"
                >
                  {keySavedFlash ? <Check size={12} /> : null}
                  {keySavedFlash ? 'Saved' : 'Save'}
                </button>
                {geminiKey && (
                  <button
                    onClick={handleClearKey}
                    className="px-3 py-1.5 bg-paper border border-line hover:border-ink-soft/40 text-ink-soft rounded-lg text-[10px] font-bold uppercase cursor-pointer transition-colors shrink-0"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto custom-scrollbar p-5 space-y-3">
          {messages.length === 0 && (
            <p className="text-xs text-ink-soft italic">
              Select a bin below and tell me what the customer needs, e.g. "3 temperature, 1 moisture".
            </p>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-[80%] rounded-xl px-3.5 py-2.5 text-xs whitespace-pre-wrap ${
                  m.role === 'user' ? 'bg-gold text-ink font-semibold' : 'bg-paper border border-line text-ink-soft'
                }`}
              >
                {m.text}
              </div>
            </div>
          ))}
          <div ref={chatEndRef} />
        </div>

        <div className="p-4 border-t border-line shrink-0 space-y-2.5">
          {binsWithYard.length > 0 && (
            <select
              value={selectedBinId ?? ''}
              onChange={(e) => setSelectedBinId(parseInt(e.target.value, 10))}
              className="w-full px-2.5 py-1.5 bg-paper border border-line rounded-lg text-xs text-ink font-bold outline-none focus:border-gold focus:ring-1 focus:ring-gold"
            >
              {binsWithYard.map(({ bin, yardName }) => (
                <option key={bin.id} value={bin.id}>
                  {yardName} — {bin.name || `Bin ${bin.id}`} ({bin.diameter}' dia)
                </option>
              ))}
            </select>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSend();
              }}
              disabled={isSending}
              placeholder='e.g. "3 temperature, 1 moisture"'
              className="flex-1 px-3 py-2 bg-paper border border-line rounded-lg text-xs text-ink outline-none focus:border-gold focus:ring-1 focus:ring-gold disabled:opacity-60"
            />
            <button
              onClick={handleSend}
              disabled={isSending}
              className="px-3.5 py-2 bg-gold hover:bg-gold-hover text-ink rounded-lg flex items-center gap-1.5 text-xs font-bold uppercase cursor-pointer transition-colors shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <Send size={13} />
              {isSending ? 'Thinking…' : 'Send'}
            </button>
          </div>
          <p className="text-[9px] text-ink-soft flex items-center gap-1">
            <AlertTriangle size={10} />
            {geminiKey ? 'Understood by Gemini using your key above.' : 'Parsed locally - add a Gemini key above for any phrasing.'}
          </p>
        </div>
      </div>
    </div>
  );
};

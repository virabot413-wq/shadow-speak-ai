import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  UserProfile,
  PredictedResponse,
  VoiceEngineConfig,
  AIModelConfig,
} from '../types';
import { SpeechSynthesisService } from '../lib/speechServices';
import {
  Users,
  UserPlus,
  ArrowLeft,
  Plus,
  Loader2,
  Volume2,
  MessageSquare,
  X,
  RefreshCw,
  Check,
} from 'lucide-react';

interface FamilyViewProps {
  onBack: () => void;
  profiles: UserProfile[];
  activeProfile: UserProfile;
  voiceConfig: VoiceEngineConfig;
  aiModelConfig: AIModelConfig;
  onAddFamilyMember: (name: string, relation: string) => void;
  onSelectProfile: (p: UserProfile) => void;
}

// A minimal relation the user can pick when adding a family member.
const RELATION_OPTIONS = ['Wife', 'Son', 'Daughter', 'Other'] as const;

// localStorage key per family member — family member === an existing UserProfile.
const topicsStorageKey = (memberName: string) => `shadow_speak_family_topics_${memberName}`;

// Load a member's saved topics (array of { id, title }). Phrases are NOT persisted,
// they are fetched/refreshed on demand.
function loadTopicsFor(memberName: string): { id: string; title: string }[] {
  try {
    const raw = localStorage.getItem(topicsStorageKey(memberName));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((t: any) => t && typeof t.title === 'string' && t.title.trim())
          .map((t: any, idx: number) => ({
            id: typeof t.id === 'string' && t.id ? t.id : `topic-${idx}-${Date.now()}`,
            title: t.title.trim(),
          }));
      }
    }
  } catch {
    // Ignore corrupt / unavailable storage — start from an empty topic list.
  }
  return [];
}

// 5 sensible static phrases about a topic, used when the AI request fails.
function buildLocalFallbackPhrases(topic: string): PredictedResponse[] {
  const t = (topic || 'this topic').trim();
  return [
    { id: 'local-fb-1', text: `I'd like to talk about ${t}.`, tag: 'Opening' },
    { id: 'local-fb-2', text: `Can you help me with ${t}?`, tag: 'Request' },
    { id: 'local-fb-3', text: `I found ${t} difficult.`, tag: 'Concern' },
    { id: 'local-fb-4', text: `Let's discuss ${t} later.`, tag: 'Schedule' },
    { id: 'local-fb-5', text: `Can you explain ${t} simply?`, tag: 'Clarify' },
  ];
}

// Short relation/context label shown under a member's name in the sub-tabs.
function memberRelationLabel(prof: UserProfile): string {
  const ctx = (prof.caregiverContext || '').trim();
  return ctx ? ctx : 'Family Member';
}

export const FamilyView: React.FC<FamilyViewProps> = ({
  onBack,
  profiles,
  activeProfile,
  voiceConfig,
  aiModelConfig,
  onAddFamilyMember,
  onSelectProfile,
}) => {
  // Persisted topics for the active member (reloaded whenever the member changes).
  const [topics, setTopics] = useState<{ id: string; title: string }[]>(() =>
    loadTopicsFor(activeProfile.name)
  );

  // The topic currently expanded with its fetched phrases.
  const [activeTopic, setActiveTopic] = useState<{ id: string; title: string } | null>(null);
  const [phrases, setPhrases] = useState<PredictedResponse[]>([]);
  const [selectedPhraseId, setSelectedPhraseId] = useState<string | null>(null);
  const [loadingPhrases, setLoadingPhrases] = useState(false);
  const [phraseError, setPhraseError] = useState<string>('');
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Inline "New Family Member" form state.
  const [showAddMember, setShowAddMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberRelation, setNewMemberRelation] = useState<string>('Wife');

  // Topic entry input.
  const [newTopicTitle, setNewTopicTitle] = useState('');

  // Refs so the persistence effect always writes the latest values to the current member's key.
  const nameRef = useRef(activeProfile.name);
  nameRef.current = activeProfile.name;
  const topicsRef = useRef(topics);
  topicsRef.current = topics;

  // Reset the topic area whenever the active family member changes.
  useEffect(() => {
    const list = loadTopicsFor(activeProfile.name);
    setTopics(list);
    setActiveTopic(null);
    setPhrases([]);
    setSelectedPhraseId(null);
    setLoadingPhrases(false);
    setPhraseError('');
  }, [activeProfile.name]);

  // Persist topics to the active member's key on change and on unmount.
  useEffect(() => {
    const persist = () => {
      try {
        localStorage.setItem(
          topicsStorageKey(nameRef.current),
          JSON.stringify(topicsRef.current)
        );
      } catch {
        // Ignore storage quota / unavailable errors.
      }
    };
    persist();
    return persist;
  }, [topics]);

  // Fetch/refresh the 5 "things I might want to say" phrases for a topic.
  const fetchPhrasesForTopic = useCallback(
    async (topic: { id: string; title: string }) => {
      setLoadingPhrases(true);
      setPhraseError('');
      setSelectedPhraseId(null);
      try {
        const res = await fetch('/api/generate-topic-phrases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            topic: topic.title,
            userProfile: activeProfile,
            count: 5,
            aiModelConfig,
          }),
        });

        // The server always returns a JSON body ({ phrases: [...] }) even when the
        // AI fails, so a non-OK status can still carry usable fallback phrases.
        const data = await res.json().catch(() => ({} as any));
        const rawPhrases: any[] = Array.isArray(data?.phrases) ? data.phrases : [];

        const normalized: PredictedResponse[] = rawPhrases
          .map((p: any, idx: number) => ({
            id: typeof p?.id === 'string' && p.id ? p.id : `tp-${topic.id}-${idx}`,
            text: typeof p?.text === 'string' ? p.text.trim() : '',
            tag:
              typeof p?.tag === 'string' && p.tag.trim() ? p.tag.trim() : 'Suggested',
          }))
          .filter((p) => p.text.length > 0);

        if (normalized.length >= 5) {
          const top5 = normalized.slice(0, 5);
          setPhrases(top5);
          setSelectedPhraseId(top5[0].id);
          setPhraseError('');
          return;
        }

        throw new Error('The AI returned fewer than 5 phrases.');
      } catch (err) {
        // Graceful fallback so the feature always works offline / on error.
        console.error('Family topic phrases failed, using local fallback:', err);
        const fallback = buildLocalFallbackPhrases(topic.title);
        setPhrases(fallback);
        setSelectedPhraseId(fallback[0].id);
        setPhraseError('Showing offline fallback phrases — check your AI setup for live results.');
      } finally {
        setLoadingPhrases(false);
      }
    },
    [activeProfile, aiModelConfig]
  );

  const handleAddFamilyMemberSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newMemberName.trim();
    if (!name) return;
    onAddFamilyMember(name, newMemberRelation);
    setShowAddMember(false);
    setNewMemberName('');
    setNewMemberRelation('Wife');
  };

  const handleAddTopic = () => {
    const title = newTopicTitle.trim();
    if (!title) return;
    const topic = {
      id: `topic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title,
    };
    setTopics((prev) => [...prev, topic]);
    setNewTopicTitle('');
    setActiveTopic(topic);
    fetchPhrasesForTopic(topic);
  };

  // Clicking a topic tab opens or refreshes its 5 phrases.
  const handleSelectTopic = (topic: { id: string; title: string }) => {
    setActiveTopic(topic);
    fetchPhrasesForTopic(topic);
  };

  const handleSpeakPhrase = useCallback(
    async (phrase: PredictedResponse) => {
      if (!phrase || !phrase.text) return;
      try {
        await SpeechSynthesisService.speak(
          phrase.text,
          voiceConfig,
          () => setIsSpeaking(true),
          () => setIsSpeaking(false),
          (err) => {
            console.error('TTS execution error:', err);
            setIsSpeaking(false);
          }
        );
      } catch (err) {
        console.error('Failed to speak phrase:', err);
        setIsSpeaking(false);
      }
    },
    [voiceConfig]
  );

  // First click selects a pill; clicking the same pill again speaks it.
  const handlePillClick = async (phrase: PredictedResponse) => {
    if (selectedPhraseId === phrase.id) {
      await handleSpeakPhrase(phrase);
    } else {
      setSelectedPhraseId(phrase.id);
    }
  };

  const handleSpeakSelected = () => {
    const selected = phrases.find((p) => p.id === selectedPhraseId) || phrases[0];
    if (selected) {
      handleSpeakPhrase(selected);
    }
  };

  const selectedPhrase = phrases.find((p) => p.id === selectedPhraseId) || null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col selection:bg-cyan-500 selection:text-slate-950">
      {/* Top navigation header */}
      <header className="bg-slate-900/90 backdrop-blur border-b border-slate-800 text-white px-4 py-3.5 sm:px-8 sticky top-0 z-30 shadow-lg">
        <div className="max-w-7xl mx-auto flex items-center justify-between gap-4">
          <div className="flex items-center space-x-3">
            <button
              onClick={onBack}
              id="family-back-btn"
              className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-sm transition-all hover:scale-[1.02] active:scale-[0.98]"
              title="Return to the Conversation Board"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Board</span>
            </button>

            <div className="h-6 w-px bg-slate-800 hidden sm:block" />

            <div className="flex items-center gap-2">
              <div className="p-2 bg-gradient-to-tr from-emerald-500 via-teal-400 to-cyan-400 rounded-xl text-slate-950 font-black shadow-md">
                <Users className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-base sm:text-lg font-black tracking-tight text-white leading-tight">
                    Family View
                  </h1>
                  <span className="text-[11px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 hidden md:inline">
                    {profiles.length} Members
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  Topics &amp; phrases for{' '}
                  <span className="text-emerald-300 font-bold">{activeProfile.name}</span>
                </p>
              </div>
            </div>
          </div>

          {/* "+ New Family Member" control + inline add form */}
          <div className="flex items-center gap-3">
            {!showAddMember && (
              <button
                type="button"
                onClick={() => setShowAddMember((v) => !v)}
                id="add-family-member-btn"
                className="flex items-center gap-2 px-5 py-2 rounded-xl font-black text-sm transition-all shadow-md bg-gradient-to-r from-emerald-500 to-teal-400 hover:from-emerald-400 hover:to-teal-300 text-slate-950 shadow-emerald-950/60 hover:scale-[1.02]"
                title="Add a new family member to the Family View"
              >
                <UserPlus className="w-4 h-4" />
                <span className="hidden sm:inline">+ New Family Member</span>
                <span className="sm:hidden">+ Add</span>
              </button>
            )}

            {showAddMember && (
              <form
                onSubmit={handleAddFamilyMemberSubmit}
                className="flex items-center gap-2 bg-slate-900 border border-emerald-800/70 rounded-2xl px-3 py-2 shadow-inner"
              >
                <input
                  type="text"
                  autoFocus
                  value={newMemberName}
                  onChange={(e) => setNewMemberName(e.target.value)}
                  placeholder="Member name"
                  className="bg-slate-950 border border-slate-800 focus:border-emerald-500 rounded-lg px-3 py-1.5 text-sm font-semibold text-white placeholder-slate-600 outline-none transition-colors w-36"
                />
                <select
                  value={newMemberRelation}
                  onChange={(e) => setNewMemberRelation(e.target.value)}
                  className="bg-slate-950 border border-slate-800 focus:border-emerald-500 rounded-lg px-3 py-1.5 text-sm font-semibold text-white outline-none transition-colors"
                >
                  {RELATION_OPTIONS.map((rel) => (
                    <option key={rel} value={rel}>
                      {rel}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-black transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowAddMember(false);
                    setNewMemberName('');
                  }}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                  title="Cancel"
                >
                  <X className="w-4 h-4" />
                </button>
              </form>
            )}
          </div>
        </div>
      </header>

      {/* Main content */}
      <main className="max-w-7xl mx-auto w-full px-4 sm:px-8 py-6 flex-1 flex flex-col space-y-6">
        {/* Sub-tabs / chips to switch between family members */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-4 sm:p-5 shadow-xl space-y-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-black uppercase tracking-wider text-slate-400">
              Family Members
            </span>
            <span className="text-xs font-bold text-emerald-400">
              Tap a member to switch
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {profiles.map((prof, idx) => {
              const isActive = prof.name === activeProfile.name;
              return (
                <button
                  key={prof.name || idx}
                  type="button"
                  onClick={() => onSelectProfile(prof)}
                  id={`family-member-tab-${idx}`}
                  className={`group text-left p-4 rounded-2xl border-2 transition-all flex items-center gap-3 ${
                    isActive
                      ? 'bg-emerald-950/40 border-emerald-500 shadow-lg shadow-emerald-950/50 ring-1 ring-emerald-500/50'
                      : 'bg-slate-950/80 border-slate-800 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <div className="w-11 h-11 shrink-0 rounded-xl bg-gradient-to-br from-emerald-600 to-teal-700 flex items-center justify-center font-black text-white text-lg shadow-md">
                    {prof.name.charAt(0).toUpperCase() || '?'}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-black text-white truncate">{prof.name}</h3>
                      {isActive && (
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-700 shrink-0">
                          Active
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] font-semibold text-slate-400 truncate block">
                      {memberRelationLabel(prof)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Active member: Topics row */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-5 sm:p-6 shadow-xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
            <div className="flex items-center gap-2">
              <div className="p-2 bg-cyan-950 text-cyan-400 rounded-lg border border-cyan-800">
                <MessageSquare className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-base font-black text-white leading-tight">Topics for {activeProfile.name}</h2>
                <p className="text-xs text-slate-400">
                  Add a topic, then tap it to open things you might want to say.
                </p>
              </div>
            </div>

            {/* "+ Add Topic" inline input */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAddTopic();
              }}
              className="flex items-center gap-2 sm:ml-auto"
            >
              <input
                type="text"
                value={newTopicTitle}
                onChange={(e) => setNewTopicTitle(e.target.value)}
                placeholder="e.g. Maths Grade 6, Dinner, Morning Routine"
                className="bg-slate-950 border border-slate-800 focus:border-cyan-500 rounded-xl px-4 py-2.5 text-sm font-semibold text-white placeholder-slate-600 outline-none transition-colors w-full sm:w-72"
              />
              <button
                type="submit"
                id="add-topic-btn"
                disabled={!newTopicTitle.trim()}
                className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl font-black text-sm bg-gradient-to-r from-cyan-500 to-teal-400 hover:from-cyan-400 hover:to-teal-300 text-slate-950 shadow-md shadow-cyan-950/40 transition-all disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                title="Add a topic"
              >
                <Plus className="w-4 h-4" />
                <span className="hidden sm:inline">Add Topic</span>
              </button>
            </form>
          </div>

          {/* Topic chips */}
          {topics.length > 0 ? (
            <div className="flex flex-wrap gap-2.5 pt-1">
              {topics.map((topic) => {
                const isActive = activeTopic?.id === topic.id;
                return (
                  <button
                    key={topic.id}
                    type="button"
                    onClick={() => handleSelectTopic(topic)}
                    id={`topic-chip-${topic.id}`}
                    className={`flex items-center gap-2 px-4 py-2.5 rounded-2xl border-2 text-sm font-bold transition-all ${
                      isActive
                        ? 'bg-cyan-950/50 border-cyan-400 text-cyan-100 shadow-lg shadow-cyan-950/50 ring-1 ring-cyan-400/40'
                        : 'bg-slate-950/80 border-slate-800 text-slate-200 hover:border-slate-700 hover:bg-slate-900'
                    }`}
                  >
                    <MessageSquare className={`w-3.5 h-3.5 ${isActive ? 'text-cyan-400' : 'text-slate-500'}`} />
                    <span className="truncate max-w-[16rem]">{topic.title}</span>
                    {isActive && !loadingPhrases && (
                      <RefreshCw className="w-3 h-3 text-cyan-400" />
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-slate-500 italic py-2">
              No topics yet — add one above to begin (try "Dinner" or "Morning Routine").
            </p>
          )}

          {/* Phrases panel for the active topic */}
          {activeTopic && (
            <div className="pt-2 border-t border-slate-800/80 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-black uppercase tracking-wider text-cyan-400 shrink-0">
                    Things I might want to say
                  </span>
                  <span className="text-sm font-bold text-white truncate">{activeTopic.title}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleSelectTopic(activeTopic)}
                  disabled={loadingPhrases}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 transition-colors disabled:opacity-40 shrink-0"
                  title="Reload phrases for this topic"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingPhrases ? 'animate-spin text-cyan-400' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>

              {/* Loading spinner */}
              {loadingPhrases && (
                <div className="flex items-center justify-center gap-2 py-6 text-sm font-bold text-cyan-400">
                  <Loader2 className="w-5 h-5 animate-spin" />
                  <span>Generating…</span>
                </div>
              )}

              {/* Error / fallback notice */}
              {!loadingPhrases && phraseError && (
                <div className="p-3 bg-amber-950/70 border border-amber-800/80 text-amber-200 text-xs font-bold rounded-xl">
                  {phraseError}
                </div>
              )}

              {/* Tappable phrase pills */}
              {!loadingPhrases && phrases.length > 0 && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {phrases.map((phrase, i) => {
                      const isSelected = selectedPhraseId === phrase.id;
                      return (
                        <button
                          key={phrase.id}
                          type="button"
                          id={`speak-pill-${i}`}
                          onClick={() => handlePillClick(phrase)}
                          className={`group text-left p-4 rounded-2xl border-2 transition-all relative ${
                            isSelected
                              ? 'bg-cyan-950/40 border-cyan-400 shadow-lg shadow-cyan-950/60 ring-1 ring-cyan-400/40'
                              : 'bg-slate-950/80 border-slate-800/90 hover:border-cyan-600/70 hover:bg-slate-900/70'
                          }`}
                          title="Tap to select, tap again to speak"
                        >
                          <div className="flex items-start justify-between gap-2 mb-2">
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-cyan-950 text-cyan-300 border border-cyan-800 uppercase tracking-wide">
                              {phrase.tag}
                            </span>
                            <span className="text-slate-500 font-black text-xs">#{i + 1}</span>
                          </div>
                          <p className={`text-sm font-semibold leading-relaxed ${isSelected ? 'text-white' : 'text-slate-200'}`}>
                            &ldquo;{phrase.text}&rdquo;
                          </p>
                          {isSelected && <Check className="w-4 h-4 text-cyan-400 mt-2" />}
                        </button>
                      );
                    })}
                  </div>

                  {/* Selected phrase + Speak */}
                  <div className="flex items-center justify-between gap-3 pt-1 border-t border-slate-800/80">
                    <div className={`flex items-center gap-2 text-sm truncate ${selectedPhrase ? 'text-slate-200' : 'text-slate-500'}`}>
                      <span className="text-cyan-400 font-black shrink-0">Ready:</span>
                      <span className="truncate italic">{selectedPhrase ? `“${selectedPhrase.text}”` : 'Tap a phrase above'}</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleSpeakSelected}
                      disabled={!selectedPhrase || isSpeaking}
                      className={`flex items-center gap-2 px-6 py-3 rounded-2xl font-black text-sm sm:text-base transition-all shrink-0 shadow-xl ${
                        selectedPhrase
                          ? 'bg-gradient-to-r from-cyan-400 to-emerald-400 text-slate-950 shadow-cyan-500/30 hover:scale-105'
                          : 'bg-slate-800 text-slate-500 cursor-not-allowed'
                      } ${isSpeaking ? 'animate-pulse' : ''}`}
                      id="family-speak-btn"
                      title="Speak the selected phrase"
                    >
                      <Volume2 className="w-5 h-5" />
                      <span>{isSpeaking ? 'Speaking…' : 'Speak'}</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-900 py-4 px-6 text-center text-xs text-slate-500 font-medium">
        Family View · Tap a topic to open things you might want to say · tap a phrase to speak
      </footer>
    </div>
  );
};

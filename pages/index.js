import { useState, useEffect, useRef } from 'react';
import Head from 'next/head';
import { modelConfigs, getAvailableModels, LAB_GROUPS, SMALL_LABS, calculateCost, calculateCostFromUsage, calculateConversationCost, buildInputText, getContextUsage, PROVIDERS } from '@/lib/llm';
import {
  CloudArrowUpIcon,
  ArrowDownTrayIcon,
  Cog6ToothIcon,
  TrashIcon,
  ArrowPathIcon,
  ExclamationCircleIcon,
  StopIcon,
  ArrowRightIcon,
  KeyIcon
} from '@heroicons/react/24/outline';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const LAB_FILTERS = ['All', ...Object.values(LAB_GROUPS), SMALL_LABS];

const DEFAULT_MODELS = ['claude-sonnet-5.5', 'gpt-6.2-sol', 'gemini-3.8-flash', 'grok-4.7', 'muse-spark-1.3', 'deepseek-v4-pro', 'kimi-k3', 'glm-5.3'];

export default function Home() {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [selectedModels, setSelectedModels] = useState(DEFAULT_MODELS);
  const [systemPrompt, setSystemPrompt] = useState('You are a helpful assistant.');
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [showSystemPrompt, setShowSystemPrompt] = useState(false);
  const [showApiKeys, setShowApiKeys] = useState(false);
  const [temperature, setTemperature] = useState(0.7);
  const [synthesisModel, setSynthesisModel] = useState('gemini-3.8-flash');
  const [showLegacyModels, setShowLegacyModels] = useState(false);
  const [labFilter, setLabFilter] = useState('All');
  const [modelSearch, setModelSearch] = useState('');
  const [reasoning, setReasoning] = useState('off'); // 'off', 'low', 'medium', 'high'
  // Panel mode: every model reads the others' replies as prior conversation. Off (default) gives
  // each model only its own replies — required for interviews, where cross-reading is contamination.
  const [panelMode, setPanelMode] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [apiKeys, setApiKeys] = useState(
    Object.fromEntries(PROVIDERS.map(({ envKey }) => [envKey, '']))
  );
  const messagesEndRef = useRef(null);

  const query = modelSearch.trim().toLowerCase();
  const visibleModels = Object.entries(getAvailableModels({ includeLegacy: showLegacyModels }))
    .flatMap(([group, models]) => labFilter === 'All' || group === labFilter ? models : [])
    .filter(m => !query || m.id.includes(query) || m.displayName.toLowerCase().includes(query));

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Load API keys from localStorage on mount
  useEffect(() => {
    const savedKeys = localStorage.getItem('quorum_api_keys');
    if (savedKeys) {
      try {
        setApiKeys(JSON.parse(savedKeys));
      } catch (e) {
        console.error('Failed to load API keys:', e);
      }
    }
  }, []);

  // Save API keys to localStorage when they change
  const updateApiKey = (key, value) => {
    const newKeys = { ...apiKeys, [key]: value };
    setApiKeys(newKeys);
    localStorage.setItem('quorum_api_keys', JSON.stringify(newKeys));
  };

  const handleSendMessage = async () => {
    if (!input.trim() || selectedModels.length === 0) return;

    const userMessage = { role: 'user', content: input };
    const newMessages = [...messages, userMessage];
    setMessages(newMessages);
    setInput('');
    await runMessages(newMessages);
  };

  // Abort controllers for requests in flight, keyed by turn timestamp and model
  const inFlight = useRef(new Map());
  const cardKey = (timestamp, model) => `${timestamp}|${model}`;

  // The timestamp identifies the turn, so a reply that lands after the turn
  // was deleted or the conversation replaced is dropped instead of misplaced.
  const setCard = (timestamp, model, card) => {
    setMessages(prev => prev.map(m => m.timestamp === timestamp && m.responses
      ? { ...m, responses: m.responses.map(r => r.model === model ? card : r) }
      : m));
  };

  // Query one model for one turn and fill its card. `history` is the conversation before the turn.
  // One request per model, so a timeout or crash in one request can't discard the others.
  // Send the multi-model turns through intact; callMultipleLLMs gives each model its own
  // history, so no model reads another's reply as something it said.
  const queryModel = async (model, history, timestamp) => {
    const key = cardKey(timestamp, model);
    const controller = new AbortController();
    inFlight.current.set(key, controller);
    let result;
    try {
      const response = await fetch('/api/llm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          action: 'multi-chat',
          messages: history.filter(m => m.role !== 'synthesis'),
          models: [model],
          temperature,
          systemPrompt,
          apiKeys,
          reasoning: reasoning !== 'off' ? reasoning : null,
          panelMode,
          webSearch
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.responses?.[0]) {
        throw new Error(data.error || `HTTP error ${response.status}`);
      }
      result = data.responses[0];
    } catch (error) {
      if (!controller.signal.aborted) console.error(`Error from ${model}:`, error);
      result = { model, error: controller.signal.aborted ? 'Stopped' : error.message, success: false, duration: 0 };
    } finally {
      inFlight.current.delete(key);
    }
    setCard(timestamp, model, result);
  };

  // Query the selected models for the given conversation (ending in a user turn)
  // and append the assistant turn, filling each model's card as its reply arrives.
  // Shared by send and retry.
  const runMessages = async (newMessages) => {
    if (selectedModels.length === 0) return;
    const timestamp = new Date().toISOString();
    setMessages([...newMessages, {
      role: 'assistant',
      responses: selectedModels.map(model => ({ model, pending: true })),
      timestamp
    }]);
    await Promise.all(selectedModels.map(model => queryModel(model, newMessages, timestamp)));
  };

  // A pending card with no request behind it (a conversation exported mid-reply, then imported)
  // is settled directly, so it can't block sending forever.
  const stopCard = (timestamp, model) => {
    const controller = inFlight.current.get(cardKey(timestamp, model));
    if (controller) controller.abort();
    else setCard(timestamp, model, { model, error: 'Stopped', success: false, duration: 0 });
  };

  // Re-query one model for an earlier turn, with the conversation as it stood before that turn.
  const retryCard = (messageIndex, model) => {
    const { timestamp } = messages[messageIndex];
    setCard(timestamp, model, { model, pending: true });
    queryModel(model, messages.slice(0, messageIndex), timestamp);
  };

  // Sending waits on every card, so a stopped or failed card unblocks the conversation.
  const awaitingReplies = messages.some(m => m.responses?.some(r => r.pending));
  const busy = isSynthesizing || awaitingReplies;

  const handleSynthesize = async (messageIndex) => {
    const message = messages[messageIndex];
    if (!message.responses) return;

    setIsSynthesizing(true);
    try {
      const response = await fetch('/api/llm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'synthesize',
          responses: message.responses,
          synthesisModel,
          apiKeys
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();

      if (data.synthesis) {
        const synthesisMessage = {
          role: 'synthesis',
          content: data.synthesis,
          model: synthesisModel,
          timestamp: new Date().toISOString()
        };

        // Insert synthesis after the responses
        const newMessages = [...messages];
        newMessages.splice(messageIndex + 1, 0, synthesisMessage);
        setMessages(newMessages);
      }
    } catch (error) {
      console.error('Error:', error);
      alert('Failed to synthesize responses');
    } finally {
      setIsSynthesizing(false);
    }
  };

  const toggleModel = (modelId) => {
    setSelectedModels(prev =>
      prev.includes(modelId)
        ? prev.filter(m => m !== modelId)
        : [...prev, modelId]
    );
  };

  const clearConversation = () => {
    if (confirm('Clear all messages?')) {
      setMessages([]);
    }
  };

  const deleteFromIndex = (index) => {
    if (confirm('Delete this message and all messages after it?')) {
      setMessages(messages.slice(0, index));
    }
  };

  // Re-run this user message: drop everything after it and re-query the models.
  const retryFromIndex = (index) => {
    if (busy) return;
    const truncated = messages.slice(0, index + 1);
    setMessages(truncated);
    runMessages(truncated);
  };

  const exportConversation = () => {
    const data = {
      // Drop cards still waiting on a reply
      messages: messages.map(m => m.responses
        ? { ...m, responses: m.responses.filter(r => !r.pending) }
        : m),
      systemPrompt,
      temperature,
      reasoning,
      panelMode,
      webSearch,
      selectedModels,
      synthesisModel,
      exportedAt: new Date().toISOString()
    };

    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `quorum-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const importConversation = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = JSON.parse(e.target.result);
        // Import whatever fields are available
        if (data.messages) setMessages(data.messages);
        if (data.systemPrompt) setSystemPrompt(data.systemPrompt);
        if (data.temperature !== undefined) setTemperature(data.temperature);
        if (data.reasoning) setReasoning(data.reasoning);
        if (data.panelMode !== undefined) setPanelMode(data.panelMode);
        if (data.webSearch !== undefined) setWebSearch(data.webSearch);
        if (data.selectedModels) setSelectedModels(data.selectedModels);
        if (data.synthesisModel) setSynthesisModel(data.synthesisModel);
        alert('Conversation imported successfully!');
      } catch (error) {
        alert('Failed to import conversation. Invalid file format.');
      }
    };
    reader.readAsText(file);
    event.target.value = ''; // Reset input
  };

  return (
    <>
      <Head>
        <title>Quorum - Multi-LLM Conversations</title>
        <meta name="description" content="Conduct conversations with multiple LLMs simultaneously" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="icon" href="/favicon.ico" />
      </Head>

      <div className="min-h-screen bg-gray-50 flex flex-col">
        {/* Header */}
        <header className="bg-white border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-4 py-4">
            <div className="flex items-center justify-between">
              <h1 className="text-2xl font-bold text-gray-900">Quorum</h1>
              <div className="flex items-center gap-2">
                {messages.length > 0 && (() => {
                  const cost = calculateConversationCost(messages, systemPrompt);
                  return (
                    <span className="hidden sm:inline text-sm text-gray-600">
                      {cost.estimated ? 'Est. Cost' : 'Cost'}: {cost.formatted}
                    </span>
                  );
                })()}
                {/* Import button */}
                <label className="cursor-pointer p-1.5 text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-md transition-colors" title="Import conversation">
                  <input
                    type="file"
                    accept=".json"
                    onChange={importConversation}
                    className="hidden"
                  />
                  <CloudArrowUpIcon className="w-5 h-5" />
                </label>
                {/* Export button */}
                <button
                  onClick={exportConversation}
                  disabled={messages.length === 0}
                  className="p-1.5 text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                  title="Export conversation"
                >
                  <ArrowDownTrayIcon className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setShowApiKeys(!showApiKeys)}
                  className={`p-1.5 rounded-md transition-colors ${showApiKeys ? 'bg-gray-100 text-gray-900' : 'text-gray-600 hover:text-gray-900 hover:bg-gray-100'
                    }`}
                  title="API Keys"
                >
                  <KeyIcon className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setShowSystemPrompt(!showSystemPrompt)}
                  className={`p-1.5 rounded-md transition-colors ${showSystemPrompt ? 'bg-gray-100 text-gray-900' : 'text-gray-600 hover:text-gray-900 hover:bg-gray-100'
                    }`}
                  title="Settings"
                >
                  <Cog6ToothIcon className="w-5 h-5" />
                </button>
                <button
                  onClick={clearConversation}
                  disabled={messages.length === 0}
                  className="p-1.5 text-gray-600 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                  title="Clear conversation"
                >
                  <TrashIcon className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>
        </header>

        {/* API Keys Section */}
        {showApiKeys && (
          <div className="bg-gray-50 border-b border-gray-200">
            <div className="max-w-7xl mx-auto px-4 py-4">
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium text-gray-700">API Keys (stored locally in browser):</label>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {PROVIDERS.map(({ envKey, label }) => (
                    <div key={envKey}>
                      <label className="text-xs text-gray-600">{label}</label>
                      <input
                        type="password"
                        value={apiKeys[envKey] || ''}
                        onChange={(e) => updateApiKey(envKey, e.target.value)}
                        className="w-full px-2 py-1 text-sm border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* System Prompt Section */}
        {showSystemPrompt && (
          <div className="bg-gray-50 border-b border-gray-200">
            <div className="max-w-7xl mx-auto px-4 py-4">
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-gray-700">System Prompt:</label>
                <textarea
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  rows="3"
                  placeholder="Enter system prompt..."
                />
                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Temperature:</label>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.1"
                      value={temperature}
                      onChange={(e) => setTemperature(parseFloat(e.target.value))}
                      className="w-32"
                    />
                    <span className="text-sm text-gray-700 w-8">{temperature}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Thinking:</label>
                    <select
                      value={reasoning}
                      onChange={(e) => setReasoning(e.target.value)}
                      className="px-2 py-1 border border-gray-300 rounded text-sm"
                      title="Enable extended thinking for supported models (Claude 4+, Gemini 2.5+, GPT-5, o-series)"
                    >
                      <option value="off">Off</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Web Search:</label>
                    <input
                      type="checkbox"
                      checked={webSearch}
                      onChange={(e) => setWebSearch(e.target.checked)}
                      className="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500"
                      title={`Let each model use its own provider's web search: ${PROVIDERS.filter(p => p.webSearch).map(p => p.label).join(', ')}. Other models answer without it. Searches are billed per search.`}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Panel Mode:</label>
                    <input
                      type="checkbox"
                      checked={panelMode}
                      onChange={(e) => setPanelMode(e.target.checked)}
                      className="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500"
                      title="On: each model reads the other models' replies as prior conversation. Off: each model sees only its own replies (use for interviews)."
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Synthesis Model:</label>
                    <select
                      value={synthesisModel}
                      onChange={(e) => setSynthesisModel(e.target.value)}
                      className="px-2 py-1 border border-gray-300 rounded text-sm"
                    >
                      {Object.entries(modelConfigs).map(([id, config]) => (
                        <option key={id} value={id}>{config.displayName}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-sm text-gray-600">Show Legacy Models:</label>
                    <input
                      type="checkbox"
                      checked={showLegacyModels}
                      onChange={(e) => setShowLegacyModels(e.target.checked)}
                      className="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Model Selection */}
        <div className="bg-white border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-4 py-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1">
              {LAB_FILTERS.map(group => (
                <button
                  key={group}
                  onClick={() => setLabFilter(group)}
                  aria-pressed={labFilter === group}
                  className={`px-2 py-0.5 rounded text-xs ${labFilter === group ? 'bg-gray-800 text-white' : 'text-gray-600 hover:bg-gray-100'}`}
                >
                  {group}
                </button>
              ))}
              <input
                type="search"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                placeholder="Search models"
                aria-label="Search models"
                className="ml-auto px-2 py-1 text-sm border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {visibleModels.map(({ id, ...model }) => (
                <button
                  key={id}
                  onClick={() => toggleModel(id)}
                  aria-pressed={selectedModels.includes(id)}
                  className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${selectedModels.includes(id)
                    ? 'text-white'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    }`}
                  style={{
                    backgroundColor: selectedModels.includes(id) ? model.color : undefined
                  }}
                  title={model.cost ? `Input: $${model.cost.input.toFixed(2)}/M tokens | Output: $${model.cost.output.toFixed(2)}/M tokens` : 'Cost info not available'}
                >
                  {model.displayName}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1 text-xs text-gray-600">
                <span>Selected:</span>
                {selectedModels.map(id => (
                  <button
                    key={id}
                    onClick={() => toggleModel(id)}
                    className="px-2 py-0.5 rounded-full text-white"
                    style={{ backgroundColor: modelConfigs[id].color }}
                    aria-label={`Remove ${modelConfigs[id].displayName}`}
                  >
                    {modelConfigs[id].displayName} ×
                  </button>
                ))}
                <button onClick={() => setSelectedModels(DEFAULT_MODELS)} className="ml-1 underline hover:text-gray-900">
                  Reset
                </button>
                <button onClick={() => setSelectedModels([])} className="ml-1 underline hover:text-gray-900">
                  Clear
                </button>
              </div>
          </div>
        </div>

        {/* Messages */}
        <main className="flex-1 overflow-y-auto bg-white">
          <div className="max-w-7xl mx-auto px-4 py-8 space-y-6 pb-24">
            {messages.map((message, index) => (
              <div key={index}>
                {message.role === 'user' && (
                  <div className="flex justify-end items-start gap-2">
                    <button
                      onClick={() => retryFromIndex(index)}
                      disabled={busy}
                      className="text-xs text-gray-400 hover:text-blue-500 mt-3 disabled:opacity-40 disabled:hover:text-gray-400"
                      title="Retry this message"
                    >
                      <ArrowPathIcon className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => deleteFromIndex(index)}
                      className="text-xs text-gray-400 hover:text-red-500 mt-3"
                      title="Delete from here"
                    >
                      <TrashIcon className="w-4 h-4" />
                    </button>
                    <div className="max-w-2xl bg-blue-500 text-white rounded-lg px-4 py-3">
                      <p className="whitespace-pre-wrap">{message.content}</p>
                    </div>
                  </div>
                )}

                {message.role === 'assistant' && message.responses && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                      {message.responses.map((response, idx) => {
                        const config = modelConfigs[response.model];
                        // Calculate input text from conversation up to this point
                        const messageIndex = messages.indexOf(message);
                        const priorMessages = messages.slice(0, messageIndex);
                        const inputText = buildInputText(priorMessages, systemPrompt);

                        return (
                          <div
                            key={idx}
                            className="bg-gray-50 rounded-lg border border-gray-200 p-4"
                            style={{ borderLeftColor: config?.color, borderLeftWidth: '3px' }}
                          >
                            <div className="flex items-center justify-between mb-2">
                              <h3 className="font-semibold text-sm" style={{ color: config?.color }}>
                                {config?.displayName}
                                {response.via && (
                                  <span className="ml-1 font-normal text-xs text-gray-400" title="The model's own provider key is not set">
                                    via {response.via}
                                  </span>
                                )}
                              </h3>
                              <div className="flex items-center gap-2">
                                {response.success && config?.cost && (
                                  <span className="text-xs text-gray-500 flex items-center gap-2">
                                    {(() => {
                                      const cost = response.usage
                                        ? calculateCostFromUsage(response.model, response.usage)
                                        : calculateCost(response.model, inputText, response.response);
                                      return (
                                        <>
                                          <span>{response.usage ? '' : '~'}{cost?.formatted || ''}</span>
                                          {response.usage?.thinkingTokens > 0 && (
                                            <span className="text-purple-500">
                                              +{(response.usage.thinkingTokens / 1000).toFixed(1)}k thinking
                                            </span>
                                          )}
                                          {response.usage?.searches > 0 && (
                                            <span className="text-teal-600">
                                              {plural(response.usage.searches, 'search', 'searches')}
                                            </span>
                                          )}
                                        </>
                                      );
                                    })()}
                                    {response.duration && (
                                      <span className="text-gray-400 border-l border-gray-300 pl-2">
                                        {(response.duration / 1000).toFixed(1)}s
                                      </span>
                                    )}
                                  </span>
                                )}
                                {response.pending && message.timestamp && (
                                  <button
                                    onClick={() => stopCard(message.timestamp, response.model)}
                                    className="flex items-center gap-1 text-xs text-gray-500 hover:text-red-600"
                                    title="Stop waiting for this model"
                                  >
                                    <StopIcon className="w-3 h-3" />
                                    Stop
                                  </button>
                                )}
                                {!response.success && !response.pending && (
                                  <>
                                    <span className="flex items-center gap-1 text-xs text-red-600">
                                      <ExclamationCircleIcon className="w-3 h-3" />
                                      Error
                                    </span>
                                    {message.timestamp && (
                                      <button
                                        onClick={() => retryCard(index, response.model)}
                                        disabled={isSynthesizing}
                                        className="flex items-center gap-1 text-xs text-gray-500 hover:text-blue-600 disabled:opacity-40 disabled:hover:text-gray-500"
                                        title="Retry this model"
                                      >
                                        <ArrowPathIcon className="w-3 h-3" />
                                        Retry
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                            <div className="text-sm text-gray-700" aria-live="polite" aria-busy={!!response.pending}>
                              {response.pending ? (
                                <p className="animate-pulse text-gray-400 italic">Waiting…</p>
                              ) : response.success ? (
                                <>
                                  {response.thinking && (
                                    <details className="mb-2 rounded border border-purple-200 bg-purple-50">
                                      <summary className="cursor-pointer px-2 py-1 text-xs text-purple-700 select-none">
                                        Thinking
                                      </summary>
                                      <p className="whitespace-pre-wrap px-2 pb-2 text-xs text-purple-900">
                                        {response.thinking}
                                      </p>
                                    </details>
                                  )}
                                  {response.search && (
                                    <details className="mb-2 rounded border border-teal-200 bg-teal-50">
                                      <summary className="cursor-pointer px-2 py-1 text-xs text-teal-700 select-none">
                                        Searched: {plural(response.search.queries.length, 'query', 'queries')}, {plural(response.search.sources.length, 'source', 'sources')}
                                      </summary>
                                      <div className="px-2 pb-2 text-xs text-teal-900">
                                        {response.search.queries.length > 0 && (
                                          <ul className="mb-1 list-disc pl-4">
                                            {response.search.queries.map((q, i) => <li key={i}>{q}</li>)}
                                          </ul>
                                        )}
                                        <ul className="list-disc pl-4">
                                          {response.search.sources.map(s => (
                                            <li key={s.url} className="truncate">
                                              <a href={s.url} target="_blank" rel="noopener noreferrer" className="underline">
                                                {s.title || s.url}
                                              </a>
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    </details>
                                  )}
                                  <p className="whitespace-pre-wrap">{response.response}</p>
                                </>
                              ) : (
                                <p className="text-red-600 italic">{response.error}</p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {message.responses.filter(r => r.success).length >= 2 && (
                      <div className="flex justify-center">
                        <button
                          onClick={() => handleSynthesize(index)}
                          disabled={busy}
                          className="px-3 py-2 bg-orange-600 text-white rounded-md hover:bg-orange-700 disabled:opacity-50 disabled:cursor-not-allowed"
                          title="Synthesize responses"
                        >
                          Synthesize Responses
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {message.role === 'synthesis' && (
                  <div className="max-w-4xl mx-auto">
                    <div className="bg-gray-50 rounded-lg p-4 border border-gray-200">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-sm font-medium text-gray-700">
                          Synthesis ({modelConfigs[message.model]?.displayName})
                        </span>
                        <div className="flex items-center gap-2">
                          {modelConfigs[message.model]?.cost && (() => {
                            // For synthesis, input includes the multiple model responses
                            const messageIndex = messages.indexOf(message);
                            const priorMessage = messages[messageIndex - 1];
                            let synthesisInput = '';

                            if (priorMessage?.responses) {
                              priorMessage.responses.forEach(r => {
                                if (r.success) {
                                  synthesisInput += modelConfigs[r.model]?.displayName + ':\n' + r.response + '\n\n';
                                }
                              });
                            }

                            return (
                              <span className="text-xs text-gray-500">
                                ~{calculateCost(message.model, synthesisInput, message.content)?.formatted || ''}
                              </span>
                            );
                          })()}
                          <button
                            onClick={() => {
                              // Find the assistant message before this synthesis
                              const messageIndex = messages.indexOf(message);
                              const priorMessageIndex = messageIndex - 1;
                              if (priorMessageIndex >= 0 && messages[priorMessageIndex].responses) {
                                // Remove the old synthesis and re-synthesize
                                setMessages(messages.filter((_, i) => i !== messageIndex));
                                setTimeout(() => handleSynthesize(priorMessageIndex), 100);
                              }
                            }}
                            disabled={busy}
                            className="text-xs px-2 py-1 text-blue-600 hover:bg-blue-50 rounded disabled:opacity-50"
                            title="Re-synthesize responses"
                          >
                            Regenerate
                          </button>
                        </div>
                      </div>
                      <p className="text-gray-700 whitespace-pre-wrap">{message.content}</p>
                    </div>
                  </div>
                )}
              </div>
            ))}

            {/* Model turns show per-card progress; this covers synthesis */}
            {isSynthesizing && (
              <div className="flex justify-center">
                <div className="animate-pulse text-gray-500">Thinking...</div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        </main>

        {/* Input Area */}
        <div className="sticky bottom-0 bg-white border-t border-gray-200">
          <div className="max-w-7xl mx-auto px-4 py-4">
            {(() => {
              if (selectedModels.length === 0) return null;
              const projected = buildInputText(messages, systemPrompt) + '\n' + input;
              const usages = selectedModels
                .map(m => ({ model: m, usage: getContextUsage(m, projected) }))
                .filter(u => u.usage);
              const over = usages.filter(u => u.usage.overLimit);
              const near = usages.filter(u => u.usage.nearLimit && !u.usage.overLimit);
              if (over.length === 0 && near.length === 0) return null;
              const worst = (over.length ? over : near)
                .sort((a, b) => b.usage.ratio - a.usage.ratio)[0];
              const pct = Math.round(worst.usage.ratio * 100);
              const color = over.length ? 'text-red-600' : 'text-orange-600';
              const verb = over.length ? 'exceeds' : 'nears';
              const affected = (over.length ? over : near)
                .map(u => modelConfigs[u.model]?.displayName || u.model)
                .join(', ');
              return (
                <p className={`text-xs ${color} mb-2`}>
                  Input {verb} context limit for {affected} ({pct}% of {modelConfigs[worst.model]?.displayName} max)
                </p>
              );
            })()}
            <div className="flex gap-3">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSendMessage();
                  }
                }}
                placeholder={selectedModels.length === 0 ? "Select models first..." : "Ask a question..."}
                disabled={busy || selectedModels.length === 0}
                rows={1}
                style={{ overflow: 'hidden', resize: 'none' }}
                className="flex-1 px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100"
              />
              <button
                onClick={handleSendMessage}
                disabled={busy || !input.trim() || selectedModels.length === 0}
                className="px-4 py-3 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Send message"
              >
                <ArrowRightIcon className="w-5 h-5" />
              </button>
            </div>
            {selectedModels.length === 0 && (
              <p className="text-xs text-orange-600 mt-1">Please select at least one model above</p>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

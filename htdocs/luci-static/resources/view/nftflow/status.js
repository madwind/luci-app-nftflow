'use strict';
'require view';
'require rpc';
'require poll';
'require ui';
'require nftflow.ui as nftflowUi';

var callStatus = rpc.declare({
    object: 'luci.nftflow',
    method: 'status',
    expect: { '': {} },
    reject: true
});

var callPackageVersion = rpc.declare({
    object: 'luci.nftflow.package',
    method: 'version',
    expect: { '': {} },
    reject: true
});

var callServiceRuntime = rpc.declare({
    object: 'luci.nftflow',
    method: 'service_runtime',
    expect: { '': {} },
    reject: true
});

var callTraffic = rpc.declare({
    object: 'luci.nftflow.metrics',
    method: 'traffic',
    expect: { '': {} },
    reject: true
});

var callAction = rpc.declare({
    object: 'luci.nftflow',
    method: 'action',
    params: [ 'name' ],
    expect: { '': {} },
    reject: true
});

var callLogRead = rpc.declare({
    object: 'log',
    method: 'read',
    params: [ 'lines', 'stream', 'oneshot' ],
    expect: { log: [] }
});

var LOG_SOURCE = /^(?:nftflow|nftflowctl)(?:\[\d+\])?:\s*/i;
var LOG_FETCH_LINES = 1000;
var LOG_LINES = LOG_FETCH_LINES;
var LOG_PENDING_MAX = LOG_FETCH_LINES;
var LOG_MAX_CHARS = 256 * 1024;
var LOG_ROW_HEIGHT = 20;
var LOG_OVERSCAN = 6;
var LOG_FRAME_BATCH = 100;
var LOG_RECONNECT_MS = 2000;

function numberOrNull(value) {
    var number = Number(value);
    return isFinite(number) && number >= 0 ? number : null;
}

function formatUptime(value) {
    var seconds = numberOrNull(value);
    if (seconds === null)
        return '—';
    seconds = Math.floor(seconds);
    var days = Math.floor(seconds / 86400);
    var hours = Math.floor(seconds % 86400 / 3600);
    var minutes = Math.floor(seconds % 3600 / 60);
    if (days > 0)
        return _('%sd %sh %sm').format(days, hours, minutes);
    if (hours > 0)
        return _('%sh %sm').format(hours, minutes);
    if (minutes > 0)
        return _('%sm').format(minutes);
    return _('%ss').format(seconds);
}

function formatRate(value) {
    var bytesPerSecond = numberOrNull(value);
    return bytesPerSecond === null ? '—' : '%s/s'.format(nftflowUi.formatBytes(bytesPerSecond));
}

function tableRow(label, value) {
    return E('tr', { 'class': 'tr' }, [
        E('th', { 'class': 'th cbi-section-table-cell' }, label),
        E('td', { 'class': 'td cbi-section-table-cell' }, value)
    ]);
}

function trafficTable() {
    return E('table', { 'class': 'table' }, [
        E('tr', { 'class': 'tr table-titles' }, [
            E('th', { 'class': 'th' }, _('Tag')),
            E('th', { 'class': 'th' }, _('Upload')),
            E('th', { 'class': 'th' }, _('Download')),
            E('th', { 'class': 'th' }, _('Uploaded')),
            E('th', { 'class': 'th' }, _('Downloaded'))
        ])
    ]);
}

function trafficSection(title, table) {
    return E('div', { 'class': 'cbi-section' }, [
        E('h3', { 'class': 'cbi-section-title' }, title),
        table
    ]);
}

function actionText(action) {
    if (action === 'start')
        return _('Start');
    if (action === 'stop')
        return _('Stop');
    if (action === 'restart')
        return _('Restart');
    return _('Service action');
}

function formatLogEntry(entry) {
    var message = entry && entry.msg != null ? String(entry.msg) : '';
    return message
        .replace(LOG_SOURCE, '')
        .replace(/^nftflow:\s*/i, '')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\n')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
}

function formatLogLines(entry) {
    return formatLogEntry(entry).split('\n');
}

function runtimeLogSection(options) {
    options = options || {};
    var logState = E('span', { 'aria-live': 'polite' }, _('Loading'));
    var logFilter = E('input', {
        'class': 'cbi-input-text',
        'type': 'search',
        'placeholder': _('Regular expression'),
        'autocomplete': 'off',
        'spellcheck': 'false',
        'aria-label': _('Filter runtime log by regular expression'),
        'title': _('Enter the regular expression without /.../.')
    });
    var logRows = E('div', { 'style': 'min-width: 100%; width: max-content; font-family: monospace; white-space: pre;' });
    var logOutput = E('div', {
        'id': 'nftflow-runtime-log', 'class': 'cbi-input-text', 'tabindex': '0',
        'style': 'display: block; width: 100%; height: 22em; padding: 0; box-sizing: border-box; overflow-x: scroll; overflow-y: auto; overflow-anchor: none;',
        'role': 'region', 'aria-label': _('NftFlow runtime log')
    }, logRows);
    var jumpButton = E('button', { 'class': 'btn cbi-button cbi-button-action', 'type': 'button' }, _('Jump to latest'));
    var copyButton = E('button', { 'class': 'btn cbi-button cbi-button-action', 'type': 'button', 'disabled': true }, _('Copy all'));
    var logStopped = false;
    var pageVisible = true;
    var logLines = [];
    var logChars = 0;
    var filterExpression = null;
    var matchingLogLines = [];
    var shownLogLines = [];
    var unseenLogLines = 0;
    var logViewDirty = false;
    var jumpToLatest = false;
    var mountedRows = new Map();
    var renderedStart = 0;
    var renderedEnd = 0;
    var renderFrame = null;
    var initialLogsLoaded = false;
    var historyRequest = null;
    var pendingLiveEntries = [];
    var pendingLogChars = 0;
    var recentLogKeys = Object.create(null);
    var recentLogKeyOrder = [];
    var recentLogKeyChars = 0;
    var streamController = null;
    var reconnectTimer = null;
    var logsDeferred = true;

    function startupBusy() {
        return typeof options.isStartupBusy === 'function' && options.isStartupBusy();
    }

    function logFilterExpression() {
        var pattern = logFilter.value;
        if (!pattern) {
            logFilter.setCustomValidity('');
            logFilter.removeAttribute('aria-invalid');
            return null;
        }

        try {
            var expression = new RegExp(pattern);
            logFilter.setCustomValidity('');
            logFilter.removeAttribute('aria-invalid');
            return expression;
        } catch (error) {
            logFilter.setCustomValidity(_('Invalid regular expression.'));
            logFilter.setAttribute('aria-invalid', 'true');
            return false;
        }
    }

    function matchesLogFilter(line) {
        return filterExpression === null || (filterExpression !== false && filterExpression.test(line.text));
    }

    function renderLogRows(start, end) {
        var lines = shownLogLines.slice(start, end);
        var visible = new Set(lines);
        mountedRows.forEach(function(node, line) {
            if (!visible.has(line)) {
                node.remove();
                mountedRows.delete(line);
            }
        });

        // Reuse rows that stay visible so appending a line does not rebuild the viewport.
        var next = null;
        for (var i = lines.length - 1; i >= 0; i--) {
            var line = lines[i];
            var node = mountedRows.get(line);
            if (!node) {
                node = E('div', {
                    'style': 'height: ' + LOG_ROW_HEIGHT + 'px; line-height: ' + LOG_ROW_HEIGHT + 'px; padding: 0 .5em;'
                }, document.createTextNode(line.text));
                logRows.insertBefore(node, next);
                mountedRows.set(line, node);
            }
            next = node;
        }

        logRows.style.paddingTop = (start * LOG_ROW_HEIGHT) + 'px';
        logRows.style.paddingBottom = ((shownLogLines.length - end) * LOG_ROW_HEIGHT) + 'px';
        renderedStart = start;
        renderedEnd = end;
    }

    function renderLogs() {
        renderFrame = null;
        var height = logOutput.clientHeight;
        if (!height)
            return;

        var scrollTop = logOutput.scrollTop;
        var followLogs = jumpToLatest || shownLogLines.length * LOG_ROW_HEIGHT - height - scrollTop <= 4;
        var changed = followLogs && logViewDirty;
        if (changed) {
            // Keep the same bounded snapshot while the user is reading away from the live tail.
            shownLogLines = matchingLogLines.slice();
            unseenLogLines = 0;
            logViewDirty = false;
            copyButton.disabled = shownLogLines.length === 0;
        }
        jumpToLatest = false;

        var top = followLogs ? Math.max(0, shownLogLines.length * LOG_ROW_HEIGHT - height) : scrollTop;
        var start = Math.max(0, Math.floor(top / LOG_ROW_HEIGHT) - LOG_OVERSCAN);
        var end = Math.min(shownLogLines.length, Math.ceil((top + height) / LOG_ROW_HEIGHT) + LOG_OVERSCAN);
        if (changed || start !== renderedStart || end !== renderedEnd)
            renderLogRows(start, end);
        if (followLogs && top !== scrollTop)
            logOutput.scrollTop = top;

        var jumpLabel = unseenLogLines ? _('Jump to latest (%d new)').format(unseenLogLines) : _('Jump to latest');
        if (jumpButton.textContent !== jumpLabel)
            jumpButton.textContent = jumpLabel;
    }

    function scheduleLogRender() {
        if (renderFrame === null && pageVisible)
            renderFrame = window.requestAnimationFrame(renderLogs);
    }

    function showLatestLogs() {
        jumpToLatest = true;
        scheduleLogRender();
    }

    async function copyLogs() {
        if (!shownLogLines.length)
            return;
        var text = shownLogLines.map(function(line) { return line.text; }).join('\n');
        if (navigator.clipboard) {
            try {
                await navigator.clipboard.writeText(text);
                ui.addNotification(null, E('p', {}, _('Runtime log copied.')));
                return;
            } catch (error) {}
        }

        var field = E('textarea', {
            'class': 'cbi-input-text', 'style': 'width: 100%; box-sizing: border-box;',
            'rows': 12, 'readonly': true, 'wrap': 'off', 'aria-label': _('NftFlow runtime log')
        });
        field.value = text;
        ui.showModal(_('Copy all'), [
            E('p', {}, _('Copy the selected log text.')),
            field,
            E('div', { 'class': 'right' }, E('button', {
                'class': 'btn cbi-button cbi-button-neutral', 'type': 'button',
                'click': function() { ui.hideModal(); }
            }, _('Close')))
        ]);
        field.focus();
        field.select();
    }

    function appendLogLine(text) {
        var line = { text: text };
        logLines.push(line);
        logChars += text.length + 1;
        if (matchesLogFilter(line)) {
            matchingLogLines.push(line);
            unseenLogLines++;
            logViewDirty = true;
        }
        while (logLines.length > LOG_LINES || logChars > LOG_MAX_CHARS) {
            var removed = logLines.shift();
            logChars -= removed.text.length + 1;
            if (matchingLogLines[0] === removed) {
                matchingLogLines.shift();
                logViewDirty = true;
            }
        }
    }

    function isRelevantLogEntry(entry) {
        var message = entry && entry.msg != null ? String(entry.msg) : '';
        return LOG_SOURCE.test(message);
    }

    function boundedLogMessage(message) {
        return message.length >= LOG_MAX_CHARS ? message.slice(0, LOG_MAX_CHARS - 2) + '…' : message;
    }

    function logEntryKey(entry) {
        return String(entry && entry.time != null ? entry.time : '') + '\n' +
            String(entry && entry.priority != null ? entry.priority : '') + '\n' +
            boundedLogMessage(entry && entry.msg != null ? String(entry.msg) : '');
    }

    function rememberLogEntry(entry) {
        var key = logEntryKey(entry);
        if (recentLogKeys[key])
            return false;

        recentLogKeys[key] = true;
        recentLogKeyOrder.push(key);
        recentLogKeyChars += key.length;
        while (recentLogKeyOrder.length > LOG_FETCH_LINES * 2 || recentLogKeyChars > LOG_MAX_CHARS * 2) {
            var removed = recentLogKeyOrder.shift();
            recentLogKeyChars -= removed.length;
            delete recentLogKeys[removed];
        }
        return true;
    }

    function queuePendingLogEntry(entry) {
        pendingLiveEntries.push(entry);
        pendingLogChars += entry.msg.length + 1;
        while (pendingLiveEntries.length > LOG_PENDING_MAX || pendingLogChars > LOG_MAX_CHARS)
            pendingLogChars -= pendingLiveEntries.shift().msg.length + 1;
    }

    function appendLogEntry(entry) {
        if (!isRelevantLogEntry(entry))
            return;
        entry = {
            time: entry.time,
            priority: entry.priority,
            msg: boundedLogMessage(String(entry.msg))
        };
        if (!initialLogsLoaded || historyRequest) {
            queuePendingLogEntry(entry);
            return;
        }
        if (!rememberLogEntry(entry))
            return;
        formatLogLines(entry).forEach(appendLogLine);
        if (logViewDirty)
            scheduleLogRender();
    }

    function mergeLogHistory(entries) {
        var history = Array.isArray(entries) ? entries : [];
        var lastSeen = history.length - 1;
        // A backfill can reach further back than the deduplication cache.
        while (lastSeen >= 0 && !recentLogKeys[logEntryKey(history[lastSeen])])
            lastSeen--;
        var combined = history.slice(lastSeen + 1).concat(pendingLiveEntries);
        pendingLiveEntries = [];
        pendingLogChars = 0;
        initialLogsLoaded = true;
        combined.forEach(appendLogEntry);
    }

    function syncRecentLogs() {
        if (!pageVisible || logStopped)
            return Promise.resolve(false);
        if (startupBusy()) {
            deferLogs();
            return Promise.resolve(false);
        }
        if (historyRequest)
            return Promise.resolve(false);

        var request = callLogRead(LOG_FETCH_LINES, false, true);
        historyRequest = request;
        return request.then(function(entries) {
            if (historyRequest !== request)
                return false;
            historyRequest = null;
            mergeLogHistory(entries);
            return true;
        }, function(error) {
            if (historyRequest !== request)
                return false;
            historyRequest = null;
            console.warn(error);
            mergeLogHistory([]);
            return false;
        });
    }

    function consumeSseFrame(frame) {
        var eventName = 'message';
        var data = [];
        frame.split(/\r?\n/).forEach(function(line) {
            if (!line || line.charAt(0) === ':') return;
            if (line.indexOf('event:') === 0) eventName = line.slice(6).trim();
            else if (line.indexOf('data:') === 0) data.push(line.slice(5).trimStart());
        });
        if (eventName !== 'message' || !data.length) return;
        try { appendLogEntry(JSON.parse(data.join('\n'))); } catch (error) { console.warn(error); }
    }

    async function pump(reader, decoder, controller) {
        var buffer = '';
        var frames = 0;
        var separator = /\r?\n\r?\n/g;
        while (!controller.signal.aborted) {
            var chunk = await reader.read();
            if (controller.signal.aborted) return;
            if (chunk.done) throw new Error('log subscription ended');
            buffer += decoder.decode(chunk.value, { stream: true });
            var offset = 0;
            var boundary;
            while ((boundary = separator.exec(buffer)) !== null) {
                consumeSseFrame(buffer.slice(offset, boundary.index));
                offset = separator.lastIndex;
                if (++frames >= LOG_FRAME_BATCH) {
                    frames = 0;
                    await new Promise(function(resolve) { window.setTimeout(resolve, 0); });
                    if (controller.signal.aborted) return;
                }
            }
            buffer = buffer.slice(offset);
        }
    }

    function clearReconnect() {
        if (reconnectTimer !== null) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
    }

    function stopLogStream() {
        clearReconnect();
        if (streamController) streamController.abort();
        streamController = null;
        historyRequest = null;
    }

    function deferLogs() {
        clearReconnect();
        logsDeferred = true;
        if (!streamController && !logStopped)
            nftflowUi.setState(logState, 'notice', _('Waiting for service...'));
    }

    function scheduleReconnect() {
        if (logStopped || !pageVisible || reconnectTimer !== null) return;
        if (startupBusy()) {
            deferLogs();
            return;
        }
        nftflowUi.setState(logState, 'notice', _('Reconnecting'));
        reconnectTimer = window.setTimeout(function() {
            reconnectTimer = null;
            startLogStream(true);
        }, LOG_RECONNECT_MS);
    }

    function startLogStream(backfill) {
        if (logStopped || !pageVisible || streamController) return Promise.resolve();
        if (startupBusy()) {
            deferLogs();
            return Promise.resolve();
        }
        if (typeof fetch !== 'function' || typeof TextDecoder !== 'function' || typeof AbortController !== 'function') {
            nftflowUi.setState(logState, 'warn', _('Unavailable'));
            return Promise.resolve();
        }

        clearReconnect();
        logsDeferred = false;
        nftflowUi.setState(logState, 'notice', _('Connecting'));
        var controller = new AbortController();
        streamController = controller;

        return fetch('/ubus/subscribe/log', {
            method: 'GET',
            headers: { 'Accept': 'text/event-stream', 'Authorization': 'Bearer ' + rpc.getSessionID() },
            credentials: 'same-origin', cache: 'no-store', signal: controller.signal
        }).then(function(response) {
            if (controller.signal.aborted) return;
            if (!response.ok || !response.body) throw new Error('log subscription HTTP ' + response.status);
            nftflowUi.setState(logState, 'ok', _('Live'));
            if (backfill || !initialLogsLoaded)
                syncRecentLogs();
            return pump(response.body.getReader(), new TextDecoder(), controller);
        }).catch(function(error) {
            if (!controller.signal.aborted) {
                console.warn(error);
                if (!initialLogsLoaded && !startupBusy())
                    syncRecentLogs();
            }
        }).then(function() {
            if (streamController === controller) streamController = null;
            if (!controller.signal.aborted) scheduleReconnect();
        });
    }

    function resumeLogs() {
        if (logStopped || !pageVisible)
            return;
        if (startupBusy()) {
            deferLogs();
            return;
        }
        logsDeferred = false;
        if (!streamController)
            startLogStream(true);
        else if (!initialLogsLoaded)
            syncRecentLogs();
    }

    function lifecycleChanged() {
        if (startupBusy()) {
            if (!streamController && !logStopped)
                deferLogs();
            return;
        }
        if (logsDeferred)
            resumeLogs();
    }

    var logResizeObserver = new ResizeObserver(scheduleLogRender);
    logResizeObserver.observe(logOutput);
    logOutput.addEventListener('scroll', scheduleLogRender, { passive: true });
    logFilter.addEventListener('input', function() {
        filterExpression = logFilterExpression();
        matchingLogLines = logLines.filter(matchesLogFilter);
        logViewDirty = true;
        showLatestLogs();
    });
    jumpButton.addEventListener('click', showLatestLogs);
    copyButton.addEventListener('click', ui.createHandlerFn(copyButton, copyLogs));

    var logStreamButton = E('button', { 'class': 'btn cbi-button cbi-button-action', 'type': 'button' }, _('Stop'));
    logStreamButton.addEventListener('click', ui.createHandlerFn(logStreamButton, function() {
        logStopped = !logStopped;
        logStreamButton.textContent = logStopped ? _('Start') : _('Stop');
        if (logStopped) {
            stopLogStream();
            nftflowUi.setState(logState, 'notice', _('Stopped'));
            return Promise.resolve();
        }
        resumeLogs();
        return Promise.resolve();
    }));

    window.addEventListener('pagehide', function() {
        pageVisible = false;
        stopLogStream();
        logResizeObserver.disconnect();
        if (renderFrame !== null)
            window.cancelAnimationFrame(renderFrame);
    }, { once: true });

    var root = E('div', { 'class': 'cbi-section' }, [
        E('h3', { 'class': 'cbi-section-title' }, _('Runtime log')),
        E('div', { 'class': 'cbi-section-descr', 'style': 'display: flex; flex-wrap: wrap; align-items: center; gap: .5rem;' }, [
            logState,
            E('div', { 'style': 'display: inline-flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-left: auto;' }, [
                E('label', { 'style': 'display: inline-flex; align-items: center; gap: .5rem;' }, [ _('Filter'), logFilter ]),
                jumpButton,
                copyButton,
                logStreamButton
            ])
        ]),
        logOutput
    ]);

    window.setTimeout(function() {
        if (!pageVisible)
            return;
        lifecycleChanged();
    }, 0);

    return {
        root: root,
        lifecycleChanged: lifecycleChanged
    };
}

return view.extend({
    handleSave: null,
    handleSaveApply: null,
    handleReset: null,

    load: function() {
        return Promise.all([
            L.resolveDefault(callStatus(), { ok: false, error: _('Unable to read service status.') }),
            L.resolveDefault(callTraffic(), { ok: true, available: false, inbounds: [], outbounds: [] }),
            L.resolveDefault(callPackageVersion(), { ok: false })
        ]);
    },

    render: function(data) {
        document.title = _('NftFlow | Overview');

        var service = E('span', { 'aria-live': 'polite' });
        var uptime = E('span');
        var firewall = E('span', { 'aria-live': 'polite' });
        var routing = E('span', { 'aria-live': 'polite' });
        var message = E('div', { 'class': 'cbi-section-descr', 'aria-live': 'polite' });
        var inboundTable = trafficTable();
        var outboundTable = trafficTable();
        var inboundSection = trafficSection(_('Inbounds'), inboundTable);
        var outboundSection = trafficSection(_('Outbounds'), outboundTable);
        var serviceButtons = [];
        var actionInProgress = false;
        var activeAction = null;
        var lastStatus = null;
        var previousTraffic = null;
        var pageVisible = true;
        var runtimeLogController = null;

        inboundSection.hidden = true;
        outboundSection.hidden = true;

        function setMessage(state, value) {
            nftflowUi.setState(message, state, value);
        }

        function startupBusy() {
            return actionInProgress && (activeAction === 'start' || activeAction === 'restart');
        }

        function notifyLogLifecycle() {
            if (runtimeLogController)
                runtimeLogController.lifecycleChanged();
        }

        function updateActionButtons() {
            var running = lastStatus && typeof lastStatus.running === 'boolean' ? lastStatus.running : null;
            serviceButtons.forEach(function(button) {
                if (button.primary) {
                    button.name = running === true ? 'restart' : 'start';
                    button.node.textContent = running === true ? _('Restart') : _('Start');
                }
                button.node.disabled = actionInProgress || running === null ||
                    (button.name === 'stop' && running === false);
            });
        }

        function updateStatus(result) {
            if (!result || result.ok !== true)
                throw new Error(nftflowUi.errorMessage(result, _('Service status is unavailable.')));

            lastStatus = result;
            var runningKnown = typeof result.running === 'boolean';
            var running = runningKnown && result.running === true;
            var pid = numberOrNull(result.pid);

            nftflowUi.setState(service, running ? 'ok' : runningKnown ? 'warn' : 'notice',
                runningKnown
                    ? running
                        ? (pid === null ? _('Running') : _('Running · PID %s').format(pid))
                        : _('Stopped')
                    : _('Unavailable'));
            nftflowUi.setText(uptime, running ? formatUptime(result.uptime) : '—');
            nftflowUi.setState(firewall, result.firewall_active === true ? 'ok' : 'warn', result.firewall_active === true ? _('Active') : _('Inactive'));
            nftflowUi.setState(routing, result.route_active === true ? 'ok' : 'warn', result.route_active === true
                ? (result.route_ipv6 === true ? _('Active · IPv4 + IPv6') : _('Active · IPv4'))
                : _('Inactive'));

            if (!running) {
                previousTraffic = null;
                hideTraffic();
            }
            if (result.runtime_error)
                setMessage('error', result.runtime_error);
            updateActionButtons();
            notifyLogLifecycle();
            return result;
        }

        function refreshStatus() {
            if (!pageVisible || actionInProgress)
                return Promise.resolve();
            return callStatus().then(updateStatus).catch(function(error) {
                console.warn(error);
            });
        }

        function trafficKey(kind, tag) {
            return kind + '\n' + tag;
        }

        function sortableTrafficValue(value, display) {
            var number = numberOrNull(value);
            return E('span', { 'data-value': number === null ? '' : String(Math.round(number)) }, display);
        }

        function renderTrafficRows(table, rows, kind, now) {
            var rendered = [];
            var previous = previousTraffic && previousTraffic.rows || Object.create(null);
            var elapsed = previousTraffic ? Math.max(0, (now - previousTraffic.time) / 1000) : 0;

            (Array.isArray(rows) ? rows : []).slice().sort(function(a, b) {
                return String(a.tag || '').localeCompare(String(b.tag || ''));
            }).forEach(function(row) {
                var tag = String(row && row.tag != null ? row.tag : '');
                var uplink = numberOrNull(row && row.uplink);
                var downlink = numberOrNull(row && row.downlink);
                if (!uplink && !downlink)
                    return;

                var old = previous[trafficKey(kind, tag)];
                var uploadRate = old && elapsed > 0 && uplink !== null && uplink >= old.uplink
                    ? (uplink - old.uplink) / elapsed : null;
                var downloadRate = old && elapsed > 0 && downlink !== null && downlink >= old.downlink
                    ? (downlink - old.downlink) / elapsed : null;

                rendered.push([
                    tag || '—',
                    sortableTrafficValue(uploadRate, formatRate(uploadRate)),
                    sortableTrafficValue(downloadRate, formatRate(downloadRate)),
                    sortableTrafficValue(uplink, uplink === null ? '—' : nftflowUi.formatBytes(uplink)),
                    sortableTrafficValue(downlink, downlink === null ? '—' : nftflowUi.formatBytes(downlink))
                ]);
            });

            cbi_update_table(table, rendered);
        }

        function hideTraffic() {
            inboundSection.hidden = true;
            outboundSection.hidden = true;
            previousTraffic = null;
        }

        function updateTraffic(result) {
            if (!result || result.ok !== true || result.available !== true) {
                hideTraffic();
                return result;
            }

            var inbounds = Array.isArray(result.inbounds) ? result.inbounds : [];
            var outbounds = Array.isArray(result.outbounds) ? result.outbounds : [];
            if (!inbounds.length || !outbounds.length) {
                hideTraffic();
                return result;
            }

            var now = Date.now();
            inboundSection.hidden = false;
            outboundSection.hidden = false;
            renderTrafficRows(inboundTable, inbounds, 'inbound', now);
            renderTrafficRows(outboundTable, outbounds, 'outbound', now);

            var snapshot = Object.create(null);
            [ [ 'inbound', inbounds ], [ 'outbound', outbounds ] ].forEach(function(group) {
                group[1].forEach(function(row) {
                    var uplink = numberOrNull(row && row.uplink);
                    var downlink = numberOrNull(row && row.downlink);
                    if (uplink !== null && downlink !== null)
                        snapshot[trafficKey(group[0], String(row.tag || ''))] = { uplink: uplink, downlink: downlink };
                });
            });
            previousTraffic = { time: now, rows: snapshot };
            return result;
        }

        function refreshTraffic() {
            if (!pageVisible || !lastStatus || lastStatus.running !== true) {
                hideTraffic();
                return Promise.resolve();
            }
            return callTraffic().then(updateTraffic).catch(function(error) {
                hideTraffic();
                console.warn(error);
            });
        }

        function waitForLifecycle(action) {
            if (!pageVisible)
                return Promise.resolve(false);
            return callServiceRuntime().then(function(state) {
                state = state || {};
                if (state.ok === false)
                    throw new Error(state.error || _('Unable to read NftFlow startup state.'));
                if (state.state === 'failed')
                    return callStatus().then(updateStatus);

                var complete = action === 'stop'
                    ? state.running !== true && state.state === 'stopped'
                    : state.ready === true;
                if (complete)
                    return callStatus().then(updateStatus);

                setMessage('notice', action === 'stop' ? _('Stopping NftFlow...') : _('Starting NftFlow...'));
                return new Promise(function(resolve) {
                    window.setTimeout(resolve, 1000);
                }).then(function() {
                    return waitForLifecycle(action);
                });
            });
        }

        function serviceAction(action) {
            actionInProgress = true;
            activeAction = action;
            setMessage('notice', _('%s requested...').format(actionText(action)));
            updateActionButtons();
            notifyLogLifecycle();

            return callAction(action).then(function(result) {
                return nftflowUi.requireOk(result, _('Service action failed.'));
            }).then(function() {
                return waitForLifecycle(action);
            }).then(function(result) {
                if (result && result.runtime_state === 'failed')
                    return false;
                setMessage('ok', _('NftFlow %s completed.').format(actionText(action)));
                return result;
            }).catch(function(error) {
                setMessage('error', nftflowUi.errorMessage(error, _('Service action failed.')));
                return false;
            }).then(function(result) {
                actionInProgress = false;
                activeAction = null;
                updateActionButtons();
                refreshTraffic();
                notifyLogLifecycle();
                return result;
            });
        }

        function serviceButton(name, title, className, primary) {
            var button = E('button', {
                'class': 'btn cbi-button ' + className,
                'type': 'button'
            }, title);
            var entry = { name: name, node: button, primary: primary === true };
            serviceButtons.push(entry);
            button.addEventListener('click', ui.createHandlerFn(button, function() {
                return serviceAction(entry.name);
            }));
            return button;
        }

        var packageVersion = data && data[2];
        var version = packageVersion && packageVersion.ok === true && packageVersion.version
            ? packageVersion.version : '—';

        var initialStatus = data && data[0];
        if (initialStatus && initialStatus.ok === true)
            updateStatus(initialStatus);
        else
            setMessage('error', nftflowUi.errorMessage(initialStatus, _('Unable to read service status.')));

        if (lastStatus && lastStatus.running === true)
            updateTraffic(data && data[1]);
        else
            hideTraffic();

        poll.add(refreshStatus, L.env.pollinterval);
        poll.add(refreshTraffic, L.env.pollinterval);
        window.addEventListener('pagehide', function() {
            pageVisible = false;
            poll.remove(refreshStatus);
            poll.remove(refreshTraffic);
        }, { once: true });

        runtimeLogController = runtimeLogSection({ isStartupBusy: startupBusy });

        var root = E('div', { 'class': 'cbi-map' }, [
            E('h2', { 'class': 'cbi-map-title', 'name': 'content' }, _('Overview')),
            E('div', { 'class': 'cbi-map-descr' }, [
                _('Managed process state, traffic statistics and NftFlow traffic-rule lifecycle.'),
                ' · ', _('Version'), ': ', E('strong', {}, version)
            ]),
            E('div', { 'class': 'cbi-section' }, [
                E('h3', { 'class': 'cbi-section-title' }, _('Runtime')),
                E('table', { 'class': 'table cbi-section-table' }, [
                    E('tbody', {}, [
                        tableRow(_('Service'), service),
                        tableRow(_('Uptime'), uptime),
                        tableRow(_('Firewall'), firewall),
                        tableRow(_('Routing'), routing)
                    ])
                ]),
                E('div', { 'class': 'cbi-page-actions' }, [
                    serviceButton('start', _('Start'), 'cbi-button-positive', true),
                    serviceButton('stop', _('Stop'), 'cbi-button-negative')
                ]),
                message
            ]),
            inboundSection,
            outboundSection,
            runtimeLogController.root
        ]);

        updateActionButtons();
        return root;
    }
});

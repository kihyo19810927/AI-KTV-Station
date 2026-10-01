using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Station.Application.Common;
using Station.Application.Configuration;
using Station.Application.Playback;
using Station.Domain.Models;

namespace Station.Infrastructure.Playback;

public sealed class MpvPlayerAdapter : IPlayerAdapter
{
    private readonly string executablePath;
    private readonly TimeSpan commandTimeout;
    private readonly ILocalDiagnosticLog? diagnosticLog;
    private readonly SemaphoreSlim operationGate = new(1, 1);
    private readonly SemaphoreSlim writeGate = new(1, 1);
    private readonly ConcurrentDictionary<long, TaskCompletionSource<JsonElement>> pending = new();
    private readonly Channel<PlayerEvent> events = Channel.CreateUnbounded<PlayerEvent>(
        new UnboundedChannelOptions { SingleWriter = false, SingleReader = false });
    private readonly object stateGate = new();
    private Process? process;
    private NamedPipeClientStream? pipe;
    private StreamReader? reader;
    private StreamWriter? writer;
    private CancellationTokenSource? lifetime;
    private Task? readTask;
    private TaskCompletionSource<bool>? fileLoaded;
    private PlayerSnapshot snapshot = EmptySnapshot(PlayerLifecycleState.Stopped);
    private long requestId;
    private bool stopping;
    // Fence the previous media until the new file is loaded; entry ids keep
    // delayed end-file events isolated after that point.
    private bool replacementEndFilePending;
    private bool explicitSkipPending;
    private long? activePlaylistEntryId;
    private readonly HashSet<long> stalePlaylistEntryIds = [];
    private CancellationTokenSource? overlayLifetime;
    private bool disposed;

    public MpvPlayerAdapter(PlayerOptions options, ILocalDiagnosticLog? diagnosticLog = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        executablePath = options.ExecutablePath;
        commandTimeout = TimeSpan.FromSeconds(options.CommandTimeoutSeconds);
        this.diagnosticLog = diagnosticLog;
    }

    internal int? ProcessId
    {
        get
        {
            try { return process is { HasExited: false } running ? running.Id : null; }
            catch (InvalidOperationException) { return null; }
        }
    }

    public async Task<Result<PlayerSnapshot>> StartAsync(CancellationToken cancellationToken = default)
    {
        await operationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            return await StartCoreAsync(cancellationToken).ConfigureAwait(false);
        }
        finally { operationGate.Release(); }
    }

    private async Task<Result<PlayerSnapshot>> StartCoreAsync(CancellationToken cancellationToken)
    {
        if (IsRunning()) return Result<PlayerSnapshot>.Success(CurrentSnapshot());
        if (string.IsNullOrWhiteSpace(executablePath) || !File.Exists(executablePath))
            return Failure("player.executable_missing", "The configured player executable is unavailable.");

        await CleanupProcessAsync().ConfigureAwait(false);
        stopping = false;
        lock (stateGate)
        {
            replacementEndFilePending = false;
            explicitSkipPending = false;
            activePlaylistEntryId = null;
            stalePlaylistEntryIds.Clear();
        }
        var pipeName = $"ai-ktv-station-{Environment.ProcessId}-{Guid.NewGuid():N}";
        var startInfo = new ProcessStartInfo
        {
            FileName = executablePath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
        };
        startInfo.ArgumentList.Add("--idle=yes");
        startInfo.ArgumentList.Add("--no-terminal");
        startInfo.ArgumentList.Add("--force-window=yes");
        startInfo.ArgumentList.Add("--audio-display=no");
        startInfo.ArgumentList.Add($"--input-ipc-server=\\\\.\\pipe\\{pipeName}");

        try
        {
            lifetime = new CancellationTokenSource();
            process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
            process.Exited += OnProcessExited;
            if (!process.Start()) return Failure("player.start_failed", "The player could not be started.");
            process.BeginErrorReadLine();
            process.BeginOutputReadLine();
            pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            using var connectionTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            connectionTimeout.CancelAfter(commandTimeout);
            await pipe.ConnectAsync(connectionTimeout.Token).ConfigureAwait(false);
            reader = new StreamReader(pipe, new UTF8Encoding(false), false, 4096, leaveOpen: true);
            writer = new StreamWriter(pipe, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true, NewLine = "\n" };
            readTask = ReadLoopAsync(lifetime.Token);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            await CleanupProcessAsync().ConfigureAwait(false);
            return Failure("player.connection_timeout", "Timed out while connecting to the player.");
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            await CleanupProcessAsync().ConfigureAwait(false);
            return Failure("player.start_failed", "The player could not be started.");
        }

        ChangeState(PlayerLifecycleState.Idle, null, null);
        Publish(new PlayerStartedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow));
        return Result<PlayerSnapshot>.Success(CurrentSnapshot());
    }

    public async Task<Result<PlayerSnapshot>> StopAsync(CancellationToken cancellationToken = default)
    {
        await operationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            var before = CurrentSnapshot();
            if (!IsRunning())
            {
                await CleanupProcessAsync().ConfigureAwait(false);
                ChangeState(PlayerLifecycleState.Stopped, null, null);
                return Result<PlayerSnapshot>.Success(CurrentSnapshot());
            }

            stopping = true;
            lock (stateGate)
            {
                replacementEndFilePending = false;
                explicitSkipPending = false;
                activePlaylistEntryId = null;
                stalePlaylistEntryIds.Clear();
            }
            if (before.PlaybackId is { } playbackId && before.State is PlayerLifecycleState.Preparing or PlayerLifecycleState.Playing or PlayerLifecycleState.Paused)
                Publish(new PlaybackEndedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, playbackId, PlaybackEndReason.Stopped));
            try { await SendCommandAsync(cancellationToken, "quit").ConfigureAwait(false); }
            catch (Exception ex) when (ex is not OperationCanceledException) { }
            await CleanupProcessAsync().ConfigureAwait(false);
            ChangeState(PlayerLifecycleState.Stopped, null, null);
            stopping = false;
            return Result<PlayerSnapshot>.Success(CurrentSnapshot());
        }
        finally { operationGate.Release(); }
    }

    public Task<Result<PlayerSnapshot>> SkipAsync(CancellationToken cancellationToken = default) =>
        ExecuteAsync(async () =>
        {
            lock (stateGate)
            {
                // A user skip is intentional and must not be swallowed by the
                // replacement fence left by the previous load.
                replacementEndFilePending = false;
                explicitSkipPending = true;
            }
            try
            {
                await SendCommandAsync(cancellationToken, "stop").ConfigureAwait(false);
                return CurrentSnapshot();
            }
            catch
            {
                lock (stateGate) explicitSkipPending = false;
                throw;
            }
        }, "player.skip_failed", "The current song could not be skipped.", cancellationToken);

    public async Task<Result<PlayerSnapshot>> LoadAsync(PlayerLoadRequest request, CancellationToken cancellationToken = default)
    {
        var validation = PlayerCommandValidation.Validate(request);
        if (validation is not null) return Result<PlayerSnapshot>.Failure(validation);
        return await ExecuteAsync(async () =>
        {
            var before = CurrentSnapshot();
            lock (stateGate)
            {
                if (activePlaylistEntryId is { } oldEntry) stalePlaylistEntryIds.Add(oldEntry);
                while (stalePlaylistEntryIds.Count > 8) stalePlaylistEntryIds.Remove(stalePlaylistEntryIds.First());
                activePlaylistEntryId = null;
                replacementEndFilePending = true;
            }
            if (before.PlaybackId is { } previous && before.State is PlayerLifecycleState.Preparing or PlayerLifecycleState.Playing or PlayerLifecycleState.Paused)
            {
                Publish(new PlaybackEndedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, previous, PlaybackEndReason.Replaced));
            }
            ChangeState(PlayerLifecycleState.Preparing, request.PlaybackId, null);
            await TraceAsync("load.begin", $"playback={request.PlaybackId}");
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (stateGate) fileLoaded = loaded;
            try
            {
                await SendCommandAsync(cancellationToken, "loadfile", request.MediaPath, "replace").ConfigureAwait(false);
                await TraceAsync("load.accepted", $"playback={request.PlaybackId}; waiting=file-loaded");
                try
                {
                    await loaded.Task.WaitAsync(TimeSpan.FromSeconds(Math.Max(120, commandTimeout.TotalSeconds)), cancellationToken).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    if (await IsRequestedMediaLoadedAsync(request.MediaPath, cancellationToken).ConfigureAwait(false))
                    {
                        await TraceAsync("load.event_missing_but_media_loaded", $"playback={request.PlaybackId}; file-loaded event was not observed");
                        await SendCommandAsync(cancellationToken, "set_property", "pause", false).ConfigureAwait(false);
                        return await RefreshSnapshotAsync(cancellationToken).ConfigureAwait(false);
                    }
                    throw new TimeoutException("等待 file-loaded 超时（媒体加载等待上限至少 120 秒）。");
                }
                // mpv retains the previous pause property when replacing a file.
                // Every queue item must start playing unless the user pauses it afterwards.
                await SendCommandAsync(cancellationToken, "set_property", "pause", false).ConfigureAwait(false);
                return await RefreshSnapshotAsync(cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                lock (stateGate) { if (ReferenceEquals(fileLoaded, loaded)) fileLoaded = null; }
            }
        }, "player.media_load_failed", "The media could not be loaded.", cancellationToken).ConfigureAwait(false);
    }

    public Task<Result<PlayerSnapshot>> PlayAsync(CancellationToken cancellationToken = default) =>
        SetPauseAsync(false, cancellationToken);

    public Task<Result<PlayerSnapshot>> PauseAsync(CancellationToken cancellationToken = default) =>
        SetPauseAsync(true, cancellationToken);

    public async Task<Result<PlayerSnapshot>> SeekAsync(TimeSpan position, CancellationToken cancellationToken = default)
    {
        var validation = PlayerCommandValidation.ValidatePosition(position);
        if (validation is not null) return Result<PlayerSnapshot>.Failure(validation);
        return await ExecuteAsync(async () =>
        {
            await SendCommandAsync(cancellationToken, "seek", position.TotalSeconds, "absolute", "exact").ConfigureAwait(false);
            return await RefreshSnapshotAsync(cancellationToken).ConfigureAwait(false);
        }, "player.seek_failed", "The playback position could not be changed.", cancellationToken).ConfigureAwait(false);
    }

    public async Task<Result<PlayerSnapshot>> SetVolumeAsync(double volume, CancellationToken cancellationToken = default)
    {
        var validation = PlayerCommandValidation.ValidateVolume(volume);
        if (validation is not null) return Result<PlayerSnapshot>.Failure(validation);
        return await ExecuteAsync(async () =>
        {
            await SendCommandAsync(cancellationToken, "set_property", "volume", volume).ConfigureAwait(false);
            lock (stateGate) snapshot = snapshot with { Volume = volume };
            return CurrentSnapshot();
        }, "player.volume_failed", "The volume could not be changed.", cancellationToken).ConfigureAwait(false);
    }

    public async Task<Result<PlayerSnapshot>> SelectAudioTrackAsync(int streamId, CancellationToken cancellationToken = default)
    {
        var validation = PlayerCommandValidation.ValidateTrack(streamId);
        if (validation is not null) return Result<PlayerSnapshot>.Failure(validation);
        return await SetPropertyAndRefreshAsync("aid", streamId, "player.audio_track_failed", "The audio track could not be selected.", cancellationToken).ConfigureAwait(false);
    }

    public async Task<Result<PlayerSnapshot>> SelectSubtitleTrackAsync(int? streamId, CancellationToken cancellationToken = default)
    {
        if (streamId is { } id && PlayerCommandValidation.ValidateTrack(id) is { } validation)
            return Result<PlayerSnapshot>.Failure(validation);
        return await SetPropertyAndRefreshAsync("sid", streamId is null ? "no" : streamId.Value,
            "player.subtitle_track_failed", "The subtitle track could not be selected.", cancellationToken).ConfigureAwait(false);
    }

    public async Task<Result<PlayerSnapshot>> ShowOverlayAsync(PlayerOverlayRequest request, CancellationToken cancellationToken = default)
    {
        if (request.Id is < 0 or > 63 || request.X < 0 || request.Y < 0 || request.Width <= 0 || request.Height <= 0 ||
            request.Stride < request.Width * 4 || request.DisplayWidth <= 0 || request.DisplayHeight <= 0 ||
            request.Bgra.Length != request.Stride * request.Height || request.Duration <= TimeSpan.Zero)
            return Result<PlayerSnapshot>.Failure(new Error("player.invalid_overlay", "The player overlay data is invalid."));

        return await ExecuteAsync(async () =>
        {
            CancellationTokenSource? previousOverlay;
            lock (stateGate)
            {
                previousOverlay = overlayLifetime;
                previousOverlay?.Cancel();
                overlayLifetime = new CancellationTokenSource();
            }
            previousOverlay?.Dispose();

            var rawPath = Path.Combine(Path.GetTempPath(), $"ai-ktv-overlay-{Guid.NewGuid():N}.bgra");
            try
            {
                await File.WriteAllBytesAsync(rawPath, request.Bgra, cancellationToken).ConfigureAwait(false);
                await SendCommandAsync(cancellationToken, "overlay-add", request.Id, request.X, request.Y, rawPath,
                    0, "bgra", request.Width, request.Height, request.Stride, request.DisplayWidth, request.DisplayHeight).ConfigureAwait(false);

                CancellationTokenSource lifetime;
                lock (stateGate) lifetime = overlayLifetime!;
                _ = RemoveOverlayAfterAsync(request.Id, request.Duration, lifetime);
                return CurrentSnapshot();
            }
            finally
            {
                try { File.Delete(rawPath); } catch (IOException) { }
            }
        }, "player.overlay_failed", "The player overlay could not be displayed.", cancellationToken).ConfigureAwait(false);
    }

    public async Task<Result<PlayerSnapshot>> GetStateAsync(CancellationToken cancellationToken = default)
    {
        if (!IsRunning()) return Result<PlayerSnapshot>.Success(CurrentSnapshot());
        return await ExecuteAsync(() => RefreshSnapshotAsync(cancellationToken), "player.state_failed",
            "The player state could not be read.", cancellationToken).ConfigureAwait(false);
    }

    public async IAsyncEnumerable<PlayerEvent> WatchEventsAsync([EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        await foreach (var item in events.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false)) yield return item;
    }

    private async Task<Result<PlayerSnapshot>> SetPauseAsync(bool pause, CancellationToken cancellationToken) =>
        await SetPropertyAndRefreshAsync("pause", pause, "player.pause_failed",
            "The playback state could not be changed.", cancellationToken).ConfigureAwait(false);

    private async Task<Result<PlayerSnapshot>> SetPropertyAndRefreshAsync(string property, object value, string code, string message, CancellationToken cancellationToken) =>
        await ExecuteAsync(async () =>
        {
            await SendCommandAsync(cancellationToken, "set_property", property, value).ConfigureAwait(false);
            return await RefreshSnapshotAsync(cancellationToken).ConfigureAwait(false);
        }, code, message, cancellationToken).ConfigureAwait(false);

    private async Task<Result<PlayerSnapshot>> ExecuteAsync(
        Func<Task<PlayerSnapshot>> action, string code, string message, CancellationToken cancellationToken)
    {
        await operationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ThrowIfDisposed();
            if (!IsRunning())
            {
                var started = await StartCoreAsync(cancellationToken).ConfigureAwait(false);
                if (started.IsFailure) return started;
            }
            try { return Result<PlayerSnapshot>.Success(await action().ConfigureAwait(false)); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
            catch (TimeoutException exception)
            {
                var current = CurrentSnapshot();
                long? entryId;
                lock (stateGate) entryId = activePlaylistEntryId;
                await TraceAsync("timeout", $"playback={current.PlaybackId}; entry={entryId}; {exception.Message}");
                var detail = $"{exception.Message} 播放编号={current.PlaybackId}; 媒体编号={entryId}; 状态={current.State}; 进度={current.Position.TotalSeconds:F1}s。";
                ChangeState(PlayerLifecycleState.Failed, current.PlaybackId,
                    new PlayerFailure("player.command_timeout", PlayerFailureKind.CommandTimeout, true, detail));
                return Result<PlayerSnapshot>.Failure(new Error("player.command_timeout", detail));
            }
            catch (MpvCommandException exception)
            {
                await TraceAsync("command.error", $"operation={code}; playback={CurrentSnapshot().PlaybackId}; message={exception.Message}");
                return Result<PlayerSnapshot>.Failure(new Error(code, message));
            }
            catch (Exception exception)
            {
                await TraceAsync("protocol.error", $"operation={code}; playback={CurrentSnapshot().PlaybackId}; type={exception.GetType().Name}; message={exception.Message}");
                return Result<PlayerSnapshot>.Failure(new Error("player.protocol_error", "The player communication failed."));
            }
        }
        finally { operationGate.Release(); }
    }

    private async Task<PlayerSnapshot> RefreshSnapshotAsync(CancellationToken cancellationToken)
    {
        var pause = await GetPropertyAsync("pause", cancellationToken).ConfigureAwait(false);
        var position = await GetOptionalDoublePropertyAsync("time-pos", cancellationToken).ConfigureAwait(false);
        var duration = await GetOptionalDoublePropertyAsync("duration", cancellationToken).ConfigureAwait(false);
        var volume = await GetOptionalDoublePropertyAsync("volume", cancellationToken).ConfigureAwait(false) ?? CurrentSnapshot().Volume;
        var audioId = ParseOptionalId(await GetPropertyAsync("aid", cancellationToken).ConfigureAwait(false));
        var subtitleId = ParseOptionalId(await GetPropertyAsync("sid", cancellationToken).ConfigureAwait(false));
        var tracksElement = await GetPropertyAsync("track-list", cancellationToken).ConfigureAwait(false);
        var tracks = ParseTracks(tracksElement);
        var current = CurrentSnapshot();
        var activeId = current.PlaybackId;
        var nextState = current.State is PlayerLifecycleState.Ended or PlayerLifecycleState.Failed
            ? current.State
            : activeId is null
                ? PlayerLifecycleState.Idle
                : pause.ValueKind == JsonValueKind.True ? PlayerLifecycleState.Paused : PlayerLifecycleState.Playing;
        var next = new PlayerSnapshot(nextState, activeId, TimeSpan.FromSeconds(Math.Max(0, position ?? 0)),
            duration is null ? null : TimeSpan.FromSeconds(duration.Value), volume, audioId, subtitleId, tracks, current.Failure);
        SetSnapshot(next);
        return next;
    }

    private async Task<bool> IsRequestedMediaLoadedAsync(string requestedPath, CancellationToken cancellationToken)
    {
        try
        {
            var path = await GetPropertyAsync("path", cancellationToken).ConfigureAwait(false);
            if (path.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(path.GetString())) return false;
            var idle = await GetPropertyAsync("idle-active", cancellationToken).ConfigureAwait(false);
            var duration = await GetOptionalDoublePropertyAsync("duration", cancellationToken).ConfigureAwait(false);
            var actualPath = Path.GetFullPath(path.GetString()!);
            var expectedPath = Path.GetFullPath(requestedPath);
            return idle.ValueKind == JsonValueKind.False && duration is > 0 &&
                string.Equals(actualPath, expectedPath, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception exception) when (exception is MpvCommandException or ArgumentException or NotSupportedException or PathTooLongException)
        {
            return false;
        }
    }

    private async Task<JsonElement> GetPropertyAsync(string name, CancellationToken cancellationToken)
    {
        var response = await SendCommandAsync(cancellationToken, "get_property", name).ConfigureAwait(false);
        return response.TryGetProperty("data", out var data) ? data.Clone() : default;
    }

    private async Task<double?> GetOptionalDoublePropertyAsync(string name, CancellationToken cancellationToken)
    {
        try
        {
            var value = await GetPropertyAsync(name, cancellationToken).ConfigureAwait(false);
            return value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) ? number : null;
        }
        catch (MpvCommandException) { return null; }
    }

    private async Task<JsonElement> SendCommandAsync(CancellationToken cancellationToken, params object[] command)
    {
        var output = writer ?? throw new MpvCommandException("not connected");
        var id = Interlocked.Increment(ref requestId);
        var completion = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!pending.TryAdd(id, completion)) throw new MpvCommandException("duplicate request id");
        try
        {
            var line = JsonSerializer.Serialize(new { command, request_id = id });
            await writeGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try { await output.WriteLineAsync(line.AsMemory(), cancellationToken).ConfigureAwait(false); }
            finally { writeGate.Release(); }
            var response = await completion.Task.WaitAsync(commandTimeout, cancellationToken).ConfigureAwait(false);
            if (!response.TryGetProperty("error", out var error) || !string.Equals(error.GetString(), "success", StringComparison.Ordinal))
                throw new MpvCommandException(error.GetString() ?? "invalid response");
            return response;
        }
        catch (TimeoutException)
        {
            // Only log command/property names: media paths may contain private data.
            var operation = command.Length > 1 && command[0] is "get_property" or "set_property"
                ? $"{command[0]} {command[1]}" : command[0].ToString();
            throw new TimeoutException($"等待 mpv 命令响应超时：{operation}；请求编号={id}；上限={commandTimeout.TotalSeconds:F0} 秒。");
        }
        finally { pending.TryRemove(id, out _); }
    }

    private async Task ReadLoopAsync(CancellationToken cancellationToken)
    {
        Exception? failure = null;
        try
        {
            while (!cancellationToken.IsCancellationRequested && await reader!.ReadLineAsync(cancellationToken).ConfigureAwait(false) is { } line)
            {
                using var document = JsonDocument.Parse(line);
                var root = document.RootElement;
                if (root.TryGetProperty("request_id", out var id) && id.TryGetInt64(out var value) && pending.TryRemove(value, out var completion))
                    completion.TrySetResult(root.Clone());
                if (root.TryGetProperty("event", out var eventName)) HandleMpvEvent(eventName.GetString(), root);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
        catch (Exception ex) { failure = ex; }
        finally
        {
            var exception = failure ?? new EndOfStreamException("mpv IPC closed");
            foreach (var completion in pending.Values) completion.TrySetException(exception);
            if (!stopping && !disposed) HandleUnexpectedExit();
        }
    }

    private async Task RemoveOverlayAfterAsync(int id, TimeSpan duration, CancellationTokenSource lifetime)
    {
        try
        {
            await Task.Delay(duration, lifetime.Token).ConfigureAwait(false);
            if (!IsRunning()) return;
            await operationGate.WaitAsync(lifetime.Token).ConfigureAwait(false);
            try
            {
                if (IsRunning()) await SendCommandAsync(lifetime.Token, "overlay-remove", id).ConfigureAwait(false);
            }
            finally { operationGate.Release(); }
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { }
        finally
        {
            lock (stateGate)
            {
                if (ReferenceEquals(overlayLifetime, lifetime)) overlayLifetime = null;
            }
            lifetime.Dispose();
        }
    }

    private void HandleMpvEvent(string? eventName, JsonElement root)
    {
        if (eventName is "start-file" or "file-loaded" or "end-file")
        {
            var eventReason = root.TryGetProperty("reason", out var value) ? value.ToString() : "missing";
            _ = TraceAsync("event", $"playback={CurrentSnapshot().PlaybackId}; event={eventName}; entry={TryGetPlaylistEntryId(root)}; reason={eventReason}");
        }
        // mpv attaches playlist_entry_id to start-file, not file-loaded.
        if (eventName == "start-file")
        {
            lock (stateGate) activePlaylistEntryId = TryGetPlaylistEntryId(root);
            return;
        }
        if (eventName == "file-loaded")
        {
            TaskCompletionSource<bool>? completion;
            lock (stateGate)
            {
                if (TryGetPlaylistEntryId(root) is { } entryId)
                {
                    activePlaylistEntryId = entryId;
                    stalePlaylistEntryIds.Remove(entryId);
                }
                replacementEndFilePending = false;
                completion = fileLoaded;
            }
            completion?.TrySetResult(true);
            return;
        }
        if (eventName != "end-file") return;
        var current = CurrentSnapshot();
        if (current.PlaybackId is not { } playbackId) return;
        var reason = root.TryGetProperty("reason", out var reasonElement) ? reasonElement.GetString() : null;
        var playlistEntryId = TryGetPlaylistEntryId(root);
        // `loadfile ... replace` emits an end-file event for the old media. The
        // adapter has already assigned the new playback id by then. mpv can
        // report that event as `replaced`, `stop`, `eof`, or with no reason.
        // The playlist entry id is the authoritative media generation; the
        // fallback fence covers older mpv builds that omit it.
        bool replacementPending;
        bool explicitSkip;
        bool staleEntry;
        bool differentActiveEntry;
        lock (stateGate)
        {
            replacementPending = replacementEndFilePending;
            staleEntry = playlistEntryId is { } entryId && stalePlaylistEntryIds.Contains(entryId);
            differentActiveEntry = playlistEntryId is { } eventEntryId && activePlaylistEntryId is { } activeEntryId && eventEntryId != activeEntryId;
            // A stale end-file must not consume the explicit-skip marker. The
            // real current-media end-file may arrive immediately afterwards.
            explicitSkip = !staleEntry && !differentActiveEntry && explicitSkipPending;
            if (explicitSkip) explicitSkipPending = false;
        }
        if (staleEntry || differentActiveEntry)
        {
            _ = TraceAsync("end.ignored", $"playback={playbackId}; entry={playlistEntryId}; stale={staleEntry}; different={differentActiveEntry}");
            return;
        }
        if (reason == "replaced" && !explicitSkip) return;
        if (replacementPending && !explicitSkip && reason != "error") return;
        if (reason == "error")
        {
            var detail = MpvEndFileDetail(root, playlistEntryId);
            var failure = new PlayerFailure(
                "player.media_load_failed",
                PlayerFailureKind.MediaLoadFailed,
                true,
                $"播放器无法播放媒体（{detail}）。");
            _ = TraceAsync("media.error", $"playback={playbackId}; {detail}");
            lock (stateGate) fileLoaded?.TrySetException(new MpvCommandException("media load failed"));
            ChangeState(PlayerLifecycleState.Failed, playbackId, failure);
            Publish(new PlaybackFailedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, playbackId, failure));
            Publish(new PlaybackEndedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, playbackId, PlaybackEndReason.Failed, reason));
            return;
        }
        ChangeState(PlayerLifecycleState.Ended, playbackId, null);
        Publish(new PlaybackEndedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, playbackId,
            reason == "eof" ? PlaybackEndReason.Completed : PlaybackEndReason.Stopped,
            string.IsNullOrWhiteSpace(reason) ? "缺少 reason" : reason,
            explicitSkip));
    }

    private static long? TryGetPlaylistEntryId(JsonElement root)
    {
        if (root.TryGetProperty("playlist_entry_id", out var entryId) && entryId.TryGetInt64(out var value))
            return value;
        return null;
    }

    private static string MpvEndFileDetail(JsonElement root, long? playlistEntryId)
    {
        var details = new List<string> { "reason=error" };
        foreach (var property in new[] { "error", "file_error" })
        {
            if (!root.TryGetProperty(property, out var value)) continue;
            var text = value.ToString().Replace('\r', ' ').Replace('\n', ' ').Trim();
            if (text.Length > 160) text = text[..160];
            if (!string.IsNullOrWhiteSpace(text)) details.Add($"{property}={text}");
        }
        if (playlistEntryId is { } entryId) details.Add($"entry={entryId}");
        return string.Join("; ", details);
    }

    private async Task TraceAsync(string code, string message)
    {
        if (diagnosticLog is null) return;
        try { await diagnosticLog.WriteAsync("Info", "player." + code, message).ConfigureAwait(false); }
        catch (Exception) { }
    }

    private void OnProcessExited(object? sender, EventArgs e)
    {
        foreach (var completion in pending.Values) completion.TrySetException(new MpvCommandException("process exited"));
        if (!stopping && !disposed) HandleUnexpectedExit();
    }

    private void HandleUnexpectedExit()
    {
        var current = CurrentSnapshot();
        if (current.State is PlayerLifecycleState.Failed or PlayerLifecycleState.Stopped) return;
        _ = TraceAsync("process.exited", $"playback={current.PlaybackId}; state={current.State}; position={current.Position.TotalSeconds:F1}s");
        var failure = new PlayerFailure("player.process_exited", PlayerFailureKind.ProcessExited, true, "The player stopped unexpectedly.");
        ChangeState(PlayerLifecycleState.Failed, current.PlaybackId, failure);
        Publish(new PlaybackFailedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, current.PlaybackId, failure));
    }

    private void ChangeState(PlayerLifecycleState state, Guid? playbackId, PlayerFailure? failure)
    {
        PlayerSnapshot previous;
        PlayerSnapshot next;
        lock (stateGate)
        {
            previous = snapshot;
            next = state is PlayerLifecycleState.Stopped or PlayerLifecycleState.Idle
                ? EmptySnapshot(state)
                : snapshot with { State = state, PlaybackId = playbackId, Failure = failure };
            snapshot = next;
        }
        if (previous.State != next.State || previous.PlaybackId != next.PlaybackId)
            Publish(new PlayerStateChangedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, next.PlaybackId, previous.State, next.State));
    }

    private void SetSnapshot(PlayerSnapshot next)
    {
        PlayerSnapshot previous;
        lock (stateGate) { previous = snapshot; snapshot = next; }
        if (previous.State != next.State)
            Publish(new PlayerStateChangedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, next.PlaybackId, previous.State, next.State));
        if (next.PlaybackId is { } playbackId && !TracksEqual(previous.Tracks, next.Tracks))
            Publish(new PlayerTracksChangedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, playbackId, next.Tracks));
        if (next.PlaybackId is { } startedId && previous.State is PlayerLifecycleState.Preparing && next.State is PlayerLifecycleState.Playing)
            Publish(new PlaybackStartedEvent(Guid.NewGuid(), DateTimeOffset.UtcNow, startedId));
    }

    private async Task CleanupProcessAsync()
    {
        lifetime?.Cancel();
        CancellationTokenSource? overlay;
        lock (stateGate)
        {
            overlay = overlayLifetime;
            overlayLifetime = null;
        }
        overlay?.Cancel();
        overlay?.Dispose();
        try { writer?.Dispose(); } catch (Exception ex) when (ex is IOException or ObjectDisposedException) { }
        try { reader?.Dispose(); } catch (Exception ex) when (ex is IOException or ObjectDisposedException) { }
        pipe?.Dispose();
        if (process is { HasExited: false } running)
        {
            try { await running.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); }
            catch (TimeoutException)
            {
                try { running.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                try { await running.WaitForExitAsync().ConfigureAwait(false); } catch (InvalidOperationException) { }
            }
        }
        if (readTask is not null)
        {
            try { await readTask.ConfigureAwait(false); } catch (Exception) { }
        }
        process?.Dispose();
        process = null;
        reader = null;
        writer = null;
        pipe = null;
        lifetime?.Dispose();
        lifetime = null;
        readTask = null;
    }

    public async ValueTask DisposeAsync()
    {
        if (disposed) return;
        stopping = true;
        await CleanupProcessAsync().ConfigureAwait(false);
        disposed = true;
        events.Writer.TryComplete();
        operationGate.Dispose();
        writeGate.Dispose();
    }

    private bool IsRunning() => process is { HasExited: false } && pipe is { IsConnected: true };
    private PlayerSnapshot CurrentSnapshot() { lock (stateGate) return snapshot; }
    private void Publish(PlayerEvent item) => events.Writer.TryWrite(item);
    private void ThrowIfDisposed() => ObjectDisposedException.ThrowIf(disposed, this);
    private static Result<PlayerSnapshot> Failure(string code, string message) => Result<PlayerSnapshot>.Failure(new Error(code, message));
    private static PlayerSnapshot EmptySnapshot(PlayerLifecycleState state) => new(state, null, TimeSpan.Zero, null, 100, null, null, []);
    private static int? ParseOptionalId(JsonElement value) => value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var id) ? id : null;
    private static bool TracksEqual(IReadOnlyList<PlayerTrack> left, IReadOnlyList<PlayerTrack> right) => left.SequenceEqual(right);

    private static IReadOnlyList<PlayerTrack> ParseTracks(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Array) return [];
        var result = new List<PlayerTrack>();
        foreach (var item in value.EnumerateArray())
        {
            if (!item.TryGetProperty("id", out var idElement) || !idElement.TryGetInt32(out var id)) continue;
            var type = GetString(item, "type") switch
            {
                "video" => MediaTrackType.Video,
                "audio" => MediaTrackType.Audio,
                "sub" => MediaTrackType.Subtitle,
                _ => (MediaTrackType?)null,
            };
            if (type is null) continue;
            var selected = item.TryGetProperty("selected", out var selectedElement) && selectedElement.ValueKind == JsonValueKind.True;
            result.Add(new PlayerTrack(id, type.Value, GetString(item, "codec"), GetString(item, "lang"), GetString(item, "title"), selected));
        }
        return result;
    }

    private static string? GetString(JsonElement item, string property) =>
        item.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private sealed class MpvCommandException(string message) : Exception(message);
}

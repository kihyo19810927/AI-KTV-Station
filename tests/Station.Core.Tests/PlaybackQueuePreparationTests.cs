using Microsoft.EntityFrameworkCore;
using Station.Application.Common;
using Station.Application.Media;
using Station.Domain.Models;
using Station.Infrastructure.Persistence;
using Station.Infrastructure.Playback;

namespace Station.Core.Tests;

public sealed class PlaybackQueuePreparationTests
{
    [Theory]
    [InlineData(AvailabilityStatus.Available)]
    [InlineData(AvailabilityStatus.Unknown)]
    public async Task Previously_unreadable_media_is_retried_when_its_source_may_be_online(AvailabilityStatus sourceAvailability)
    {
        var databasePath = Path.Combine(Path.GetTempPath(), $"ai-ktv-queue-retry-{Guid.NewGuid():N}.db");
        try
        {
            var options = new DbContextOptionsBuilder<StationDbContext>()
                .UseSqlite($"Data Source={databasePath};Pooling=False")
                .Options;
            await using var database = new StationDbContext(options);
            await database.Database.MigrateAsync();
            var source = new MediaSource { Name = "fixture", RootPath = Path.GetTempPath(), Availability = sourceAvailability };
            var media = CreateMedia(source, "retry.mkv", 10, DateTimeOffset.Parse("2026-09-01T00:00:00Z"));
            media.Availability = AvailabilityStatus.Unreadable;
            media.ProbeFingerprint = "already-probed";
            var room = new RoomSession { JoinCode = "654321", CreatedAt = DateTimeOffset.UtcNow };
            var guest = new Guest { RoomSession = room, Nickname = "主持人", TokenHash = Guid.NewGuid().ToString("N"), JoinedAt = DateTimeOffset.UtcNow, ExpiresAt = DateTimeOffset.UtcNow.AddHours(1) };
            var item = new QueueItem { RoomSession = room, Song = media.Song, RequestedByGuest = guest, Position = 1, Status = QueueItemStatus.Waiting, RequestedAt = DateTimeOffset.UtcNow };
            database.AddRange(source, guest, item);
            await database.SaveChangesAsync();

            var selected = await new EfPlaybackQueueStore(database).GetNextAsync(room.Id);

            Assert.NotNull(selected);
            Assert.Equal(item.Id, selected!.QueueItemId);
            Assert.Equal(media.Id, selected.MediaFileId);
            Assert.Null(selected.PreflightFailure);
        }
        finally
        {
            if (File.Exists(databasePath)) File.Delete(databasePath);
        }
    }

    [Fact]
    public async Task Probe_failed_head_is_offered_to_player_without_a_fourth_probe_and_next_waiting_item_is_probed()
    {
        var databasePath = Path.Combine(Path.GetTempPath(), $"ai-ktv-queue-probe-{Guid.NewGuid():N}.db");
        try
        {
            var options = new DbContextOptionsBuilder<StationDbContext>()
                .UseSqlite($"Data Source={databasePath};Pooling=False")
                .Options;
            await using var database = new StationDbContext(options);
            await database.Database.MigrateAsync();

            var source = new MediaSource
            {
                Name = "fixture",
                RootPath = Path.Combine(Path.GetTempPath(), "ai-ktv-fixture"),
                Availability = AvailabilityStatus.Unknown,
            };
            var firstMedia = CreateMedia(source, "first.mkv", 10, DateTimeOffset.Parse("2026-09-01T00:00:00Z"));
            var secondMedia = CreateMedia(source, "second.mkv", 20, DateTimeOffset.Parse("2026-09-02T00:00:00Z"));
            var room = new RoomSession { JoinCode = "123456", CreatedAt = DateTimeOffset.UtcNow };
            var guest = new Guest
            {
                RoomSession = room,
                Nickname = "访客1",
                TokenHash = Guid.NewGuid().ToString("N"),
                JoinedAt = DateTimeOffset.UtcNow,
                ExpiresAt = DateTimeOffset.UtcNow.AddHours(1),
            };
            var first = new QueueItem
            {
                RoomSession = room,
                Song = firstMedia.Song,
                RequestedByGuest = guest,
                Position = 1,
                Status = QueueItemStatus.ProbeFailed,
                RequestedAt = DateTimeOffset.UtcNow,
            };
            var second = new QueueItem
            {
                RoomSession = room,
                Song = secondMedia.Song,
                RequestedByGuest = guest,
                Position = 2,
                RequestedAt = DateTimeOffset.UtcNow,
            };
            database.AddRange(source, guest, first, second);
            await database.SaveChangesAsync();

            var probe = new RecordingProbe();
            var store = new EfPlaybackQueueStore(database, probe);

            var selectedFirst = await store.GetNextAsync(room.Id);
            Assert.Equal(first.Id, selectedFirst?.QueueItemId);
            Assert.Equal(firstMedia.Id, selectedFirst?.MediaFileId);
            Assert.Null(selectedFirst?.PreflightFailure);
            Assert.Empty(probe.Paths);
            Assert.Null(firstMedia.ProbeFingerprint);
            Assert.Null(secondMedia.ProbeFingerprint);

            _ = await store.GetNextAsync(room.Id);
            Assert.Empty(probe.Paths);

            await store.SetQueueStatusAsync(first.Id, QueueItemStatus.Skipped, DateTimeOffset.UtcNow);
            var selectedSecond = await store.GetNextAsync(room.Id);
            Assert.Equal(second.Id, selectedSecond?.QueueItemId);
            Assert.Single(probe.Paths);
            Assert.Equal(Path.Combine(source.RootPath, "second.mkv"), probe.Paths[0]);
        }
        finally
        {
            if (File.Exists(databasePath)) File.Delete(databasePath);
        }
    }

    private static MediaFile CreateMedia(MediaSource source, string relativePath, long size, DateTimeOffset lastWriteTime)
    {
        var song = new Song
        {
            Title = Path.GetFileNameWithoutExtension(relativePath),
            Availability = AvailabilityStatus.Available,
        };
        var media = new MediaFile
        {
            Song = song,
            MediaSource = source,
            RelativePath = relativePath,
            SizeBytes = size,
            LastWriteTime = lastWriteTime,
            Availability = AvailabilityStatus.Available,
        };
        song.MediaFiles.Add(media);
        source.Files.Add(media);
        return media;
    }

    private sealed class RecordingProbe : IMediaProbe
    {
        public List<string> Paths { get; } = [];

        public Task<Result<MediaProbeResult>> ProbeAsync(string mediaPath, CancellationToken cancellationToken = default)
        {
            Paths.Add(mediaPath);
            return Task.FromResult(Result<MediaProbeResult>.Success(new MediaProbeResult(12.5, [])));
        }
    }
}

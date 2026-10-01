using Microsoft.EntityFrameworkCore;
using System.Linq.Expressions;
using Station.Application.Scanning;
using Station.Domain.Models;
using Station.Infrastructure.Persistence;

namespace Station.Infrastructure.Scanning;

public sealed class EfMediaScanRepository(StationDbContext database) : IMediaScanRepository
{
    public async Task<IReadOnlyList<ArtistIdentity>> ListArtistsAsync(CancellationToken cancellationToken = default) =>
        await database.Artists.AsNoTracking().Select(x => new ArtistIdentity(x.Id, x.NormalizedName)).ToArrayAsync(cancellationToken);

    public Task<MediaSource?> FindSourceAsync(Guid sourceId, CancellationToken cancellationToken = default) =>
        database.MediaSources.SingleOrDefaultAsync(x => x.Id == sourceId, cancellationToken);

    public async Task<IReadOnlyList<MediaFile>> ListFilesAsync(Guid sourceId, CancellationToken cancellationToken = default) =>
        await database.MediaFiles
            .Include(x => x.Tracks)
            .Include(x => x.TrackMapping)
            .Include(x => x.Song).ThenInclude(x => x.Artists).ThenInclude(x => x.Artist)
            .Where(x => x.MediaSourceId == sourceId)
            .ToListAsync(cancellationToken);

    public async Task<IReadOnlyList<MediaFile>> ListFilesOutsideRootDirectoriesAsync(Guid sourceId, IReadOnlyCollection<string> excludedDirectoryNames, CancellationToken cancellationToken = default)
    {
        var file = Expression.Parameter(typeof(MediaFile), "file");
        Expression predicate = Expression.Equal(Expression.Property(file, nameof(MediaFile.MediaSourceId)), Expression.Constant(sourceId));
        var relativePath = Expression.Property(file, nameof(MediaFile.RelativePath));
        var startsWith = typeof(string).GetMethod(nameof(string.StartsWith), [typeof(string)])!;
        foreach (var name in excludedDirectoryNames)
        {
            var excludedPrefix = name.Replace('\\', '/').TrimEnd('/') + "/";
            predicate = Expression.AndAlso(predicate, Expression.Not(Expression.Call(relativePath, startsWith, Expression.Constant(excludedPrefix))));
        }
        var filter = Expression.Lambda<Func<MediaFile, bool>>(predicate, file);
        return await database.MediaFiles
            .Include(x => x.Tracks)
            .Include(x => x.TrackMapping)
            .Include(x => x.Song).ThenInclude(x => x.Artists).ThenInclude(x => x.Artist)
            .Where(filter)
            .ToListAsync(cancellationToken);
    }

    public Task AddFileAsync(MediaFile file, CancellationToken cancellationToken = default) => database.MediaFiles.AddAsync(file, cancellationToken).AsTask();
    public Task AddTrackAsync(MediaTrack track, CancellationToken cancellationToken = default) => database.MediaTracks.AddAsync(track, cancellationToken).AsTask();
    public Task AddRunAsync(ScanRun run, CancellationToken cancellationToken = default) => database.ScanRuns.AddAsync(run, cancellationToken).AsTask();
    public Task SaveChangesAsync(CancellationToken cancellationToken = default) => database.SaveChangesAsync(cancellationToken);
}

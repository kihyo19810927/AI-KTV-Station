using Station.Domain.Models;

namespace Station.Application.Scanning;

public interface IMediaScanRepository
{
    Task<IReadOnlyList<ArtistIdentity>> ListArtistsAsync(CancellationToken cancellationToken = default);
    Task<MediaSource?> FindSourceAsync(Guid sourceId, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<MediaFile>> ListFilesAsync(Guid sourceId, CancellationToken cancellationToken = default);
    async Task<IReadOnlyList<MediaFile>> ListFilesOutsideRootDirectoriesAsync(Guid sourceId, IReadOnlyCollection<string> excludedDirectoryNames, CancellationToken cancellationToken = default)
    {
        var files = await ListFilesAsync(sourceId, cancellationToken);
        var excluded = excludedDirectoryNames.ToHashSet(StringComparer.OrdinalIgnoreCase);
        return files.Where(file => !excluded.Contains(file.RelativePath.Replace('\\', '/').Split('/')[0])).ToArray();
    }
    Task AddFileAsync(MediaFile file, CancellationToken cancellationToken = default);
    Task AddTrackAsync(MediaTrack track, CancellationToken cancellationToken = default);
    Task AddRunAsync(ScanRun run, CancellationToken cancellationToken = default);
    Task SaveChangesAsync(CancellationToken cancellationToken = default);
}

public sealed record ArtistIdentity(Guid Id, string NormalizedName);

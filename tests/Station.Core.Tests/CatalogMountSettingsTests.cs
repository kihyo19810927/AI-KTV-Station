using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Station.Application.Catalog;
using Station.Application.Common;
using Station.Application.Configuration;
using Station.Application.Scanning;
using Station.Domain.Models;
using Station.Infrastructure.Persistence;

namespace Station.Core.Tests;

public sealed class CatalogMountSettingsTests
{
    [Fact]
    public async Task Import_and_scan_use_saved_mount_and_ignore_legacy_request_mount()
    {
        await using var baseFactory = new StationApiTests.ApiFactory();
        var root = Path.Combine(Path.GetTempPath(), "ktv-saved-mount");
        var store = new FakeSettingsStore(root);
        var importer = new FakeImporter();
        var scans = new FakeScans();
        await using var factory = baseFactory.WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<IStationSettingsStore>(); services.AddSingleton<IStationSettingsStore>(store);
            services.RemoveAll<ICatalogJsonImportService>(); services.AddSingleton<ICatalogJsonImportService>(importer);
            services.RemoveAll<IScanCoordinator>(); services.AddSingleton<IScanCoordinator>(scans);
        }));
        using var client = factory.CreateClient();

        var importResponse = await client.PostAsJsonAsync("/api/manage/catalog/import", new { indexPath = "fixture.jsonl", mountRoot = "wrong-root" });
        Assert.Equal(HttpStatusCode.OK, importResponse.StatusCode);
        Assert.Equal(root, importer.MountRoot);

        Guid sourceId;
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var database = scope.ServiceProvider.GetRequiredService<StationDbContext>();
            var source = new MediaSource { Name = "115 JSON 曲库", RootPath = "old-root" };
            database.MediaSources.Add(source);
            await database.SaveChangesAsync();
            sourceId = source.Id;
        }
        var scanResponse = await client.PostAsJsonAsync("/api/manage/catalog/scan", new { mountRoot = "wrong-root" });
        Assert.Equal(HttpStatusCode.Accepted, scanResponse.StatusCode);
        Assert.Equal(sourceId, scans.StartedSourceId);
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var database = scope.ServiceProvider.GetRequiredService<StationDbContext>();
            Assert.Equal(Path.GetFullPath(root), await database.MediaSources.Where(x => x.Id == sourceId).Select(x => x.RootPath).SingleAsync());
        }
    }

    [Fact]
    public async Task Saving_settings_remaps_existing_catalog_source_for_playback()
    {
        await using var baseFactory = new StationApiTests.ApiFactory();
        var store = new FakeSettingsStore("old-root");
        await using var factory = baseFactory.WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<IStationSettingsStore>(); services.AddSingleton<IStationSettingsStore>(store);
        }));
        using var client = factory.CreateClient();
        Guid sourceId;
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var database = scope.ServiceProvider.GetRequiredService<StationDbContext>();
            var source = new MediaSource { Name = "115 JSON 曲库", RootPath = "old-root" };
            database.MediaSources.Add(source);
            await database.SaveChangesAsync();
            sourceId = source.Id;
        }

        var root = Path.Combine(Path.GetTempPath(), "ktv-new-mount");
        var response = await client.PutAsJsonAsync("/api/manage/settings", new StationOptions { Storage = new StorageOptions { MediaMountRoot = root } });
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Equal(root, store.Options.Storage.MediaMountRoot);
        await using var check = factory.Services.CreateAsyncScope();
        var saved = check.ServiceProvider.GetRequiredService<StationDbContext>();
        Assert.Equal(Path.GetFullPath(root), await saved.MediaSources.Where(x => x.Id == sourceId).Select(x => x.RootPath).SingleAsync());
    }

    private sealed class FakeSettingsStore(string root) : IStationSettingsStore
    {
        public StationOptions Options { get; private set; } = new() { Storage = new StorageOptions { MediaMountRoot = root } };
        public Task<Result<StationOptions>> LoadAsync(CancellationToken cancellationToken = default) => Task.FromResult(Result<StationOptions>.Success(Options));
        public Task<Result<bool>> SaveAsync(StationOptions options, CancellationToken cancellationToken = default)
        { Options = options; return Task.FromResult(Result<bool>.Success(true)); }
    }

    private sealed class FakeImporter : ICatalogJsonImportService
    {
        public string? MountRoot { get; private set; }
        public Task<Result<CatalogImportResult>> ImportAsync(string indexPath, string mountRoot, IProgress<CatalogImportProgress>? progress = null, CancellationToken cancellationToken = default)
        { MountRoot = mountRoot; return Task.FromResult(Result<CatalogImportResult>.Success(new(0, 0, 0, 0))); }
    }

    private sealed class FakeScans : IScanCoordinator
    {
        public Guid StartedSourceId { get; private set; }
        public Result<ScanOperationStatus> Start(Guid mediaSourceId)
        {
            StartedSourceId = mediaSourceId;
            return Result<ScanOperationStatus>.Success(new(Guid.NewGuid(), mediaSourceId, ScanStatus.Pending, DateTimeOffset.UtcNow, null, 0, 0, 0, null));
        }
        public Result<ScanOperationStatus> Get(Guid scanRunId) => Result<ScanOperationStatus>.Failure(new Error("unused", "unused"));
        public Result<ScanOperationStatus> Cancel(Guid scanRunId) => Result<ScanOperationStatus>.Failure(new Error("unused", "unused"));
    }
}

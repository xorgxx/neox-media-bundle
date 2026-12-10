<?php

declare(strict_types=1);

namespace Neox\MediaBundle\Tests\Unit\Service;

use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\EntityRepository;
use Neox\MediaBundle\Entity\Media;
use Neox\MediaBundle\Enum\MediaType;
use Neox\MediaBundle\Enum\MediaSource;
use Neox\MediaBundle\Service\HlsPlaylistMetadataReader;
use Neox\MediaBundle\Service\MediaFileSynchronizer;
use PHPUnit\Framework\TestCase;

final class MediaFileSynchronizerHlsTest extends TestCase
{
    private string $root;

    protected function setUp(): void
    {
        $this->root = sys_get_temp_dir().'/neox-hls-sync-'.bin2hex(random_bytes(6));
        mkdir($this->root.'/hls/movie/720p', 0777, true);
    }

    protected function tearDown(): void
    {
        if (!is_dir($this->root)) {
            return;
        }

        foreach (new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($this->root, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST,
        ) as $entry) {
            $entry->isDir() ? rmdir($entry->getPathname()) : unlink($entry->getPathname());
        }
        rmdir($this->root);
    }

    public function testImportsOnlyCompleteMasterAndLinksItToSourceVideo(): void
    {
        $this->writeCompleteHls();
        $source = (new Media())
            ->setFilename('movie.mp4')
            ->setOriginalName('movie.mp4')
            ->setType(MediaType::VIDEO);
        $this->setMediaId($source, 42);
        $persisted = [];

        $repository = $this->createMock(EntityRepository::class);
        $repository->expects(self::exactly(2))->method('findBy')->willReturnCallback(
            static fn (array $criteria): array => isset($criteria['type']) ? [$source] : [],
        );
        $entityManager = $this->createMock(EntityManagerInterface::class);
        $entityManager->expects(self::exactly(2))->method('getRepository')->with(Media::class)->willReturn($repository);
        $entityManager->expects(self::once())->method('persist')->willReturnCallback(
            static function (Media $media) use (&$persisted): void {
                $persisted[] = $media;
            },
        );
        $entityManager->expects(self::once())->method('flush');

        $result = (new MediaFileSynchronizer($entityManager, new HlsPlaylistMetadataReader()))
            ->synchronizeHls($this->root);

        self::assertSame(['imported' => 1, 'skipped' => 0], $result);
        self::assertCount(1, $persisted);
        self::assertSame(42, $persisted[0]->getMetadata()['source_media_id']);
        self::assertSame(
            ['storageDir' => 'home/hls/movie', 'filename' => 'master.m3u8'],
            $source->getMetadata()['hls']['manifest'],
        );
        self::assertSame(1280, $source->getMetadata()['hls']['width']);
    }

    public function testSkipsMasterUntilRenditionPlaylistAndSegmentsAreComplete(): void
    {
        file_put_contents(
            $this->root.'/hls/movie/master.m3u8',
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3100000,RESOLUTION=1280x720\n720p/index.m3u8\n",
        );
        file_put_contents($this->root.'/hls/movie/720p/index.m3u8', "#EXTM3U\n#EXTINF:6.0,\nsegment.ts\n");
        file_put_contents($this->root.'/hls/movie/720p/segment.ts', '');
        $entityManager = $this->createMock(EntityManagerInterface::class);
        $repository = $this->createMock(EntityRepository::class);
        $repository->expects(self::once())->method('findBy')->willReturn([]);
        $entityManager->method('getRepository')->willReturn($repository);
        $entityManager->expects(self::never())->method('persist');
        $entityManager->expects(self::once())->method('flush');

        $result = (new MediaFileSynchronizer($entityManager, new HlsPlaylistMetadataReader()))
            ->synchronizeHls($this->root);

        self::assertSame(['imported' => 0, 'skipped' => 1], $result);
    }

    public function testSynchronizationRemovesMissingSourceAndItsHlsFilesWithoutTouchingOtherVideo(): void
    {
        mkdir($this->root.'/home/videos', 0777, true);
        mkdir($this->root.'/hls/deleted/720p', 0777, true);
        mkdir($this->root.'/hls/kept/720p', 0777, true);
        file_put_contents($this->root.'/home/videos/kept.mp4', 'video');
        file_put_contents($this->root.'/hls/deleted/master.m3u8', 'playlist');
        file_put_contents($this->root.'/hls/deleted/720p/segment.ts', 'segment');
        file_put_contents($this->root.'/hls/kept/master.m3u8', 'playlist');
        file_put_contents($this->root.'/hls/kept/720p/segment.ts', 'segment');

        $deletedSource = (new Media())->setFilename('deleted.mp4')->setSource(MediaSource::FILE);
        $keptSource = (new Media())->setFilename('kept.mp4')->setStorageDir('home/videos')->setSource(MediaSource::FILE)->setType(MediaType::VIDEO);
        $deletedPlaylist = (new Media())->setFilename('master.m3u8')->setStorageDir('home/hls/deleted')
            ->setSource(MediaSource::FILE)->setMetadata(['source_media_id' => 101]);
        $keptPlaylist = (new Media())->setFilename('master.m3u8')->setStorageDir('home/hls/kept')
            ->setSource(MediaSource::FILE)->setMetadata(['source_media_id' => 202]);
        $this->setMediaId($deletedSource, 101);
        $this->setMediaId($keptSource, 202);
        $deletedSource->setMetadata(['hls' => ['manifest' => ['storageDir' => 'home/hls/deleted', 'filename' => 'master.m3u8']]]);

        $repository = $this->createMock(EntityRepository::class);
        $repository->expects(self::once())->method('findAll')->willReturn([$deletedSource, $keptSource, $deletedPlaylist, $keptPlaylist]);
        $entityManager = $this->createMock(EntityManagerInterface::class);
        $entityManager->expects(self::once())->method('getRepository')->with(Media::class)->willReturn($repository);
        $removed = [];
        $entityManager->expects(self::exactly(2))->method('remove')->willReturnCallback(
            static function (Media $media) use (&$removed): void { $removed[] = $media; },
        );
        $entityManager->expects(self::never())->method('persist');
        $entityManager->expects(self::once())->method('flush');

        $result = (new MediaFileSynchronizer($entityManager, new HlsPlaylistMetadataReader()))->synchronize($this->root);

        self::assertSame(['imported' => 3, 'skipped' => 2, 'deleted' => 2], $result);
        self::assertSame([$deletedSource, $deletedPlaylist], $removed);
        self::assertNotContains($keptSource, $removed, 'An existing source media must never be removed.');
        self::assertNotContains($keptPlaylist, $removed, 'HLS media belonging to an existing source must never be removed.');
        self::assertDirectoryDoesNotExist($this->root.'/hls/deleted');
        self::assertFileExists($this->root.'/hls/kept/master.m3u8');
        self::assertFileExists($this->root.'/hls/kept/720p/segment.ts');
        self::assertDirectoryExists($this->root.'/hls/kept');
    }

    public function testSynchronizationRemovesHlsFolderWhoseSourceWasAlreadyDeletedFromDatabase(): void
    {
        mkdir($this->root.'/hls/orphan/720p', 0777, true);
        file_put_contents($this->root.'/hls/orphan/master.m3u8', 'playlist');
        file_put_contents($this->root.'/hls/orphan/720p/segment.ts', 'segment');
        $orphanPlaylist = (new Media())->setFilename('master.m3u8')->setStorageDir('home/hls/orphan')
            ->setSource(MediaSource::FILE)->setMetadata(['source_media_id' => 999]);

        $repository = $this->createMock(EntityRepository::class);
        $repository->expects(self::once())->method('findAll')->willReturn([$orphanPlaylist]);
        $entityManager = $this->createMock(EntityManagerInterface::class);
        $entityManager->method('getRepository')->with(Media::class)->willReturn($repository);
        $entityManager->expects(self::once())->method('remove')->with($orphanPlaylist);
        $entityManager->expects(self::once())->method('flush');

        $result = (new MediaFileSynchronizer($entityManager, new HlsPlaylistMetadataReader()))->synchronize($this->root);

        self::assertSame(['imported' => 1, 'skipped' => 1, 'deleted' => 1], $result);
        self::assertDirectoryDoesNotExist($this->root.'/hls/orphan');
    }

    private function writeCompleteHls(): void
    {
        file_put_contents(
            $this->root.'/hls/movie/master.m3u8',
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3100000,RESOLUTION=1280x720\n720p/index.m3u8\n",
        );
        file_put_contents(
            $this->root.'/hls/movie/720p/index.m3u8',
            "#EXTM3U\n#EXTINF:6.0,\nsegment.ts\n#EXT-X-ENDLIST\n",
        );
        file_put_contents($this->root.'/hls/movie/720p/segment.ts', '');
    }

    private function setMediaId(Media $media, int $id): void
    {
        $property = new \ReflectionProperty(Media::class, 'id');
        $property->setValue($media, $id);
    }
}

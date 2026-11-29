<?php

declare(strict_types=1);

namespace Neox\MediaBundle\Tests\Unit\Service;

use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\EntityRepository;
use Neox\MediaBundle\Entity\Media;
use Neox\MediaBundle\Enum\MediaType;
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

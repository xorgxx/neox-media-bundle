<?php

declare(strict_types=1);

namespace Neox\MediaBundle\Service;

use Doctrine\ORM\EntityManagerInterface;
use Neox\MediaBundle\Entity\Media;
use Neox\MediaBundle\Enum\MediaSource;
use Neox\MediaBundle\Enum\MediaStatus;
use Neox\MediaBundle\Enum\MediaType;
use Symfony\Component\Mime\MimeTypes;

final class MediaFileSynchronizer
{
    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly HlsPlaylistMetadataReader $hlsMetadataReader,
    ) {
    }

    /** @return array{imported:int, skipped:int, deleted:int} */
    public function synchronize(string $root): array
    {
        $imported = 0;
        $skipped = 0;
        if (!is_dir($root)) {
            return ['imported' => 0, 'skipped' => 0, 'deleted' => 0];
        }
        $known = [];
        $allMedia = $this->em->getRepository(Media::class)->findAll();
        foreach ($allMedia as $existing) {
            $known[($existing->getStorageDir() ?? '').'/'.$existing->getFilename()] = $existing;
        }
        $present = [];
        $iterator = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($root, \FilesystemIterator::SKIP_DOTS));
        foreach ($iterator as $file) {
            if (!$file->isFile() || in_array(strtolower($file->getExtension()), ['ts', 'm4s'], true)) {
                ++$skipped;
                continue;
            }
            $relative = str_replace('\\', '/', substr($file->getPathname(), strlen(rtrim($root, DIRECTORY_SEPARATOR)) + 1));
            $dir = dirname($relative);
            $dir = str_starts_with($relative, 'home/')
                ? ($dir === '.' ? 'home' : trim($dir, '/'))
                : ($dir === '.' ? 'home' : 'home/'.trim($dir, '/'));
            $name = basename($relative);
            $key = $dir.'/'.$name;
            $present[$key] = true;
            $isHls = strtolower($file->getExtension()) === 'm3u8';
            if (isset($known[$key])) {
                $media = $known[$key];
                $updated = false;
                if ($media->getStatus() === MediaStatus::PENDING) {
                    $media->setStatus(MediaStatus::READY);
                    $updated = true;
                }
                if ($isHls && $media->getType() !== MediaType::VIDEO) {
                    $media->setType(MediaType::VIDEO)->setMimeType('application/vnd.apple.mpegurl');
                    $updated = true;
                }
                if ($isHls && $this->applyHlsMetadata($media, $file->getPathname(), $root)) {
                    $updated = true;
                }
                if ($updated) {
                    ++$imported;
                } else {
                    ++$skipped;
                }
                continue;
            }
            $media = new Media();
            $media->setFilename($name)->setOriginalName($name)->setSource(MediaSource::FILE)->setStorageDir($dir);
            $mime = $isHls ? 'application/vnd.apple.mpegurl' : (MimeTypes::getDefault()->guessMimeType($file->getPathname()) ?? 'application/octet-stream');
            $type = $isHls || str_starts_with($mime, 'video/') ? MediaType::VIDEO : (str_starts_with($mime, 'audio/') ? MediaType::AUDIO : (str_starts_with($mime, 'image/') ? MediaType::IMAGE : MediaType::OTHER));
            $media->setMimeType($mime)
                ->setType($type)
                ->setStatus(MediaStatus::READY)
                ->setSize($file->getSize())
                ->setTitle($isHls ? basename(dirname($file->getPathname())) : pathinfo($name, PATHINFO_FILENAME));
            if ($isHls) {
                $this->applyHlsMetadata($media, $file->getPathname(), $root);
            }
            $this->em->persist($media);
            $known[$key] = $media;
            ++$imported;
        }

        $removedSources = [];
        $mediaById = [];
        foreach ($allMedia as $media) {
            if ($media->getId() !== null) {
                $mediaById[$media->getId()] = $media;
            }
            if ($media->getSource() !== MediaSource::FILE || $media->getFilename() === null) {
                continue;
            }
            $key = ($media->getStorageDir() ?? '').'/'.$media->getFilename();
            if (isset($present[$key])) {
                continue;
            }

            $this->em->remove($media);
            $removedSources[$media->getId() ?? spl_object_id($media)] = $media;
        }
        $deleted = count($removedSources);

        if ($removedSources !== []) {
            foreach ($allMedia as $media) {
                if (isset($removedSources[$media->getId() ?? spl_object_id($media)])) {
                    continue;
                }
                $sourceId = $media->getMetadata()['source_media_id'] ?? null;
                if (!is_int($sourceId)) {
                    continue;
                }
                if (!isset($removedSources[$sourceId]) && isset($mediaById[$sourceId])) {
                    continue;
                }

                $this->em->remove($media);
                ++$deleted;
                if (is_string($media->getStorageDir())) {
                    $this->removeHlsDirectory($root, $media->getStorageDir());
                }
            }

            foreach ($removedSources as $source) {
                $manifest = $source->getMetadata()['hls']['manifest'] ?? null;
                if (!is_array($manifest) || !is_string($manifest['storageDir'] ?? null)) {
                    continue;
                }

                $this->removeHlsDirectory($root, $manifest['storageDir']);
            }
        }

        // Also remove stale HLS records whose source was already removed from
        // the database before this synchronization and therefore cannot be
        // found in $removedSources.
        foreach ($allMedia as $media) {
            if (isset($removedSources[$media->getId() ?? spl_object_id($media)])) {
                continue;
            }
            $sourceId = $media->getMetadata()['source_media_id'] ?? null;
            if (!is_int($sourceId) || isset($mediaById[$sourceId])) {
                continue;
            }
            $this->em->remove($media);
            ++$deleted;
            if (is_string($media->getStorageDir())) {
                $this->removeHlsDirectory($root, $media->getStorageDir());
            }
        }
        $deleted += $this->removeOrphanHlsDirectories($root, $allMedia, $removedSources);
        $this->em->flush();

        return ['imported' => $imported, 'skipped' => $skipped, 'deleted' => $deleted];
    }

    /** @param list<Media> $allMedia
     * @param array<int, Media> $removedSources
     */
    private function removeOrphanHlsDirectories(string $root, array $allMedia, array $removedSources): int
    {
        $hlsRoot = realpath($root.DIRECTORY_SEPARATOR.'hls');
        if ($hlsRoot === false || !is_dir($hlsRoot)) {
            return 0;
        }

        $activeIdentifiers = [];
        foreach ($allMedia as $media) {
            if ($media->getType() !== MediaType::VIDEO || isset($removedSources[$media->getId() ?? spl_object_id($media)])) {
                continue;
            }
            $activeIdentifiers[] = $this->normalizeHlsIdentifier((string) $media->getId());
            $activeIdentifiers[] = $this->normalizeHlsIdentifier(pathinfo((string) $media->getFilename(), PATHINFO_FILENAME));
            $activeIdentifiers[] = $this->normalizeHlsIdentifier(pathinfo((string) $media->getOriginalName(), PATHINFO_FILENAME));
        }
        $activeIdentifiers = array_values(array_filter(array_unique($activeIdentifiers)));

        $deleted = 0;
        foreach (new \DirectoryIterator($hlsRoot) as $entry) {
            if (!$entry->isDir() || $entry->isDot()) {
                continue;
            }
            $dirName = $this->normalizeHlsIdentifier($entry->getFilename());
            $belongsToActiveVideo = false;
            foreach ($activeIdentifiers as $identifier) {
                if ($dirName === $identifier || str_starts_with($dirName, $identifier.'-')) {
                    $belongsToActiveVideo = true;
                    break;
                }
            }
            if ($belongsToActiveVideo || !is_file($entry->getPathname().DIRECTORY_SEPARATOR.'master.m3u8')) {
                continue;
            }

            $this->removeHlsDirectory($root, 'home/hls/'.$entry->getFilename());
        }

        return $deleted;
    }

    private function removeHlsDirectory(string $root, string $storageDir): void
    {
        $rootPath = realpath($root);
        if ($rootPath === false || !str_starts_with($storageDir, 'home/')) {
            return;
        }

        $directory = realpath($rootPath.DIRECTORY_SEPARATOR.substr($storageDir, strlen('home/')));
        if ($directory === false || !str_starts_with($directory, $rootPath.DIRECTORY_SEPARATOR) || !is_dir($directory)) {
            return;
        }

        $iterator = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($directory, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST,
        );
        foreach ($iterator as $entry) {
            $entry->isDir() ? @rmdir($entry->getPathname()) : @unlink($entry->getPathname());
        }
        @rmdir($directory);
    }

    /** Import completed HLS master playlists and link them to their source videos. */
    /** @return array{imported: int, skipped: int} */
    public function synchronizeHls(string $root): array
    {
        if (!is_dir($root)) {
            return ['imported' => 0, 'skipped' => 0];
        }

        $videos = $this->em->getRepository(Media::class)->findBy(['type' => MediaType::VIDEO]);
        $byIdentifier = [];
        foreach ($videos as $video) {
            foreach ([
                (string) $video->getId(),
                pathinfo((string) $video->getFilename(), PATHINFO_FILENAME),
                pathinfo((string) $video->getOriginalName(), PATHINFO_FILENAME),
            ] as $identifier) {
                $identifier = $this->normalizeHlsIdentifier($identifier);
                if ($identifier !== '') {
                    $byIdentifier[$identifier][$video->getId() ?? spl_object_id($video)] = $video;
                }
            }
        }

        $imported = $skipped = 0;
        $iterator = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($root, \FilesystemIterator::SKIP_DOTS));
        foreach ($iterator as $file) {
            if (!$file->isFile() || $file->getFilename() !== 'master.m3u8') {
                continue;
            }
            $folder = basename(dirname($file->getPathname()));
            $matches = $byIdentifier[$this->normalizeHlsIdentifier($folder)] ?? [];
            $hlsMetadata = $this->readCompletedHls($file->getPathname(), $root);
            if (count($matches) !== 1 || $hlsMetadata === []) {
                ++$skipped;
                continue;
            }
            $source = array_values($matches)[0];
            $relative = str_replace('\\', '/', substr($file->getPathname(), strlen(rtrim($root, DIRECTORY_SEPARATOR)) + 1));
            $dir = 'home/'.dirname($relative);
            $name = basename($relative);
            $playlist = null;
            foreach ($this->em->getRepository(Media::class)->findBy(['filename' => $name]) as $existing) {
                if ($existing->getStorageDir() === $dir) {
                    $playlist = $existing;
                    break;
                }
            }
            if ($playlist === null) {
                $playlist = (new Media())->setFilename($name)->setOriginalName($name)->setStorageDir($dir)
                    ->setSource(MediaSource::FILE)->setType(MediaType::VIDEO)->setStatus(MediaStatus::READY)
                    ->setMimeType('application/vnd.apple.mpegurl')->setTitle($source->getTitle() ?? $source->getOriginalName());
                $this->em->persist($playlist);
            }
            $metadata = $playlist->getMetadata();
            $metadata['source_media_id'] = $source->getId();
            $playlist->setMetadata($metadata)->setSize($file->getSize());
            $this->applyHlsMetadata($playlist, $file->getPathname(), $root);

            // Keep a reverse link on the source so callers can discover its
            // HLS rendition without scanning the media library for manifests.
            $sourceMetadata = $source->getMetadata();
            $hlsMetadata['manifest'] = ['storageDir' => $dir, 'filename' => $name];
            if (($sourceMetadata['hls'] ?? null) !== $hlsMetadata) {
                $sourceMetadata['hls'] = $hlsMetadata;
                $source->setMetadata($sourceMetadata);
            }
            ++$imported;
        }
        $this->em->flush();

        return ['imported' => $imported, 'skipped' => $skipped];
    }

    private function normalizeHlsIdentifier(string $identifier): string
    {
        return strtolower(trim(preg_replace('/[^A-Za-z0-9._-]+/', '_', $identifier) ?? '', '._'));
    }

    /**
     * A master is complete only after every referenced rendition playlist has
     * an end marker and every referenced segment is present on disk.
     *
     * @return array<string, mixed>
     */
    private function readCompletedHls(string $manifestPath, string $root): array
    {
        $metadata = $this->hlsMetadataReader->read($manifestPath, $root);
        if ($metadata === [] || !isset($metadata['variants']) || $metadata['variants'] === []) {
            return [];
        }

        $rootPath = realpath($root);
        $manifestDir = realpath(dirname($manifestPath));
        if ($rootPath === false || $manifestDir === false) {
            return [];
        }

        foreach ($metadata['variants'] as $variant) {
            $uri = $variant['uri'];
            if ($uri === '' || str_contains($uri, '?') || str_contains($uri, '#') || str_starts_with($uri, '/')) {
                return [];
            }
            $playlistPath = realpath($manifestDir.DIRECTORY_SEPARATOR.$uri);
            if ($playlistPath === false || !str_starts_with($playlistPath, rtrim($rootPath, DIRECTORY_SEPARATOR).DIRECTORY_SEPARATOR) || !is_file($playlistPath)) {
                return [];
            }
            $lines = @file($playlistPath, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
            if ($lines === false || !in_array('#EXT-X-ENDLIST', $lines, true)) {
                return [];
            }
            foreach ($lines as $line) {
                $line = trim($line);
                if ($line === '' || str_starts_with($line, '#')) {
                    continue;
                }
                $segmentPath = realpath(dirname($playlistPath).DIRECTORY_SEPARATOR.$line);
                if ($segmentPath === false || !str_starts_with($segmentPath, rtrim($rootPath, DIRECTORY_SEPARATOR).DIRECTORY_SEPARATOR) || !is_file($segmentPath)) {
                    return [];
                }
            }
        }

        return $metadata;
    }

    private function applyHlsMetadata(Media $media, string $manifestPath, string $root): bool
    {
        $hls = $this->hlsMetadataReader->read($manifestPath, $root);
        if ($hls === []) {
            return false;
        }

        $metadata = $media->getMetadata();
        $changed = ($metadata['hls'] ?? null) !== $hls;
        if ($changed) {
            $metadata['hls'] = $hls;
            $media->setMetadata($metadata);
        }

        if (isset($hls['width']) && $media->getWidth() !== $hls['width']) {
            $media->setWidth($hls['width']);
            $changed = true;
        }
        if (isset($hls['height']) && $media->getHeight() !== $hls['height']) {
            $media->setHeight($hls['height']);
            $changed = true;
        }
        if (isset($hls['duration']) && $media->getDuration() !== $hls['duration']) {
            $media->setDuration($hls['duration']);
            $changed = true;
        }

        return $changed;
    }
}

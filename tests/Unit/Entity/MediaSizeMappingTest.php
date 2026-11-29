<?php

declare(strict_types=1);

namespace Neox\MediaBundle\Tests\Unit\Entity;

use Doctrine\DBAL\Types\Types;
use Neox\MediaBundle\Entity\Media;
use PHPUnit\Framework\TestCase;
use ReflectionProperty;

final class MediaSizeMappingTest extends TestCase
{
    public function testFileSizeUsesBigintMapping(): void
    {
        $property = new ReflectionProperty(Media::class, 'size');
        $column = $property->getAttributes(\Doctrine\ORM\Mapping\Column::class)[0]->newInstance();

        self::assertSame(Types::BIGINT, $column->type);
    }
}

import { Injectable } from '@nestjs/common';
import { PackageCategory } from '@prisma/client';
import { PackagesService } from '../../modules/packages/services/packages.service';
import { TourPackageEntity } from '../../modules/packages/entities/package.entity';
import { ConvState } from '../state/conversation.state';
import { ChatCard, FlowResult } from './flow.types';

const CATEGORY_ALIASES: Record<string, PackageCategory> = {
  adventure: PackageCategory.ADVENTURE,
  nature: PackageCategory.NATURE,
  romantic: PackageCategory.ROMANTIC,
  romance: PackageCategory.ROMANTIC,
  wildlife: PackageCategory.WILDLIFE,
  family: PackageCategory.FAMILY,
  cultural: PackageCategory.CULTURAL,
  culture: PackageCategory.CULTURAL,
  beach: PackageCategory.BEACH,
  luxury: PackageCategory.LUXURY,
};

function packageToCard(pkg: TourPackageEntity): ChatCard {
  return {
    type: 'package',
    id: pkg.id,
    title: pkg.name,
    subtitle: `${pkg.duration} days · ${pkg.category}`,
    price: Number(pkg.basePrice),
    currency: 'USD',
    imageUrl: pkg.images?.[0],
    meta: {
      season: pkg.bestSeason,
      capacity: String(pkg.maxCapacity),
      status: pkg.status,
    },
    link: `/packages/${pkg.id}`,
  };
}

@Injectable()
export class FindPackagesFlow {
  constructor(private readonly packagesService: PackagesService) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const lower = message.toLowerCase();

    // Package detail request — UUID-like or "detail" keyword with id in slots
    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) {
      return this.getDetail(uuidMatch[0]);
    }

    // Featured
    if (/featured|popular|top|best/.test(lower)) {
      return this.getFeatured();
    }

    // Category
    for (const [alias, category] of Object.entries(CATEGORY_ALIASES)) {
      if (lower.includes(alias)) {
        return this.getByCategory(category);
      }
    }

    // Default: list all
    return this.listAll();
  }

  private async listAll(): Promise<FlowResult> {
    const result = await this.packagesService.getAllPackages({ page: 1, limit: 8 });
    if (!result.data.length) {
      return {
        reply: 'No packages found right now. Check back soon!',
        quickReplies: ['Featured packages', 'Adventure tours', 'Beach packages'],
        clearIntent: true,
      };
    }
    return {
      reply: `Here are our available tour packages (${result.total} total):`,
      cards: result.data.map(packageToCard),
      quickReplies: ['Featured packages', 'Adventure', 'Beach', 'Family', 'Luxury'],
      clearIntent: true,
    };
  }

  private async getFeatured(): Promise<FlowResult> {
    const packages = await this.packagesService.getFeaturedPackages();
    if (!packages.length) {
      return { reply: 'No featured packages at the moment.', clearIntent: true };
    }
    return {
      reply: `Our featured packages:`,
      cards: packages.map(packageToCard),
      quickReplies: ['Book a package', 'See all packages'],
      clearIntent: true,
    };
  }

  private async getByCategory(category: PackageCategory): Promise<FlowResult> {
    const result = await this.packagesService.getPackagesByCategory(category, { page: 1, limit: 8 });
    if (!result.data.length) {
      return {
        reply: `No ${category.toLowerCase()} packages found right now.`,
        quickReplies: ['See all packages', 'Featured packages'],
        clearIntent: true,
      };
    }
    return {
      reply: `${category.charAt(0) + category.slice(1).toLowerCase()} packages:`,
      cards: result.data.map(packageToCard),
      quickReplies: ['Book a package', 'See all packages'],
      clearIntent: true,
    };
  }

  private async getDetail(id: string): Promise<FlowResult> {
    try {
      const pkg = await this.packagesService.getPackageById(id);
      const itinerary = pkg.itineraries
        ?.sort((a, b) => a.day - b.day)
        .map((d) => `Day ${d.day}: ${d.title}`)
        .join('\n') ?? 'No itinerary added yet.';

      const inclusions = pkg.inclusions?.map((i) => `• ${i.inclusion} (${i.type})`).join('\n') ?? 'None listed.';

      return {
        reply: `**${pkg.name}**\n${pkg.description}\n\n📅 Duration: ${pkg.duration} days\n💰 From $${Number(pkg.basePrice)}\n🌤 Best season: ${pkg.bestSeason}\n\n**Itinerary:**\n${itinerary}\n\n**Inclusions:**\n${inclusions}`,
        cards: [packageToCard(pkg)],
        quickReplies: ['Book this package', 'See all packages'],
        clearIntent: true,
      };
    } catch {
      return {
        reply: 'Package not found. Here are our available packages:',
        links: [{ label: 'Browse packages', url: '/packages' }],
        clearIntent: true,
      };
    }
  }
}

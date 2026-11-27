import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AiService } from './ai.service';
import { ChatRequestDto } from './dto/chat.dto';

/** Optional JWT — does not reject unauthenticated requests */
class OptionalJwtGuard extends AuthGuard('jwt') {
  handleRequest(err: any, user: any) {
    return user ?? null;
  }
}

@ApiTags('ai')
@Controller('api/ai')
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Post('chat')
  @UseGuards(OptionalJwtGuard)
  @ApiOperation({ summary: 'AI chatbot — JWT optional' })
  async chat(@Body() dto: ChatRequestDto, @Req() req: Request) {
    const user = (req as any).user as { id: string; role: string } | null;
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
    return this.aiService.handleChat(dto, user?.id ?? null, user?.role ?? null, ip);
  }
}

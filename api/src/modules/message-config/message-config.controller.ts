import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { UserRoleType } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { MessageConfigService } from './message-config.service';
import { UpdateMessageConfigDto } from './dto/message-config.dto';

@Controller('message-config')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MessageConfigController {
  constructor(private readonly messageConfigService: MessageConfigService) {}

  /**
   * GET /message-config
   * Fetch saved default payment status & fee reminder templates (reused in /fees Student Accounts).
   */
  @Get()
  @Roles(
    UserRoleType.SUPER_ADMIN,
    UserRoleType.ACADEMY_ADMIN,
    UserRoleType.ACCOUNTANT,
    UserRoleType.STAFF,
  )
  async getConfig() {
    return this.messageConfigService.getConfig();
  }

  /**
   * PUT /message-config
   * Super Admin updates default message templates & payment metadata once for academy-wide reuse.
   */
  @Put()
  @Roles(UserRoleType.SUPER_ADMIN)
  async updateConfig(
    @Body() dto: UpdateMessageConfigDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.messageConfigService.updateConfig(dto, actorId);
  }

  /**
   * POST /message-config/reset
   * Super Admin resets message templates to factory defaults.
   */
  @Post('reset')
  @Roles(UserRoleType.SUPER_ADMIN)
  async resetDefaults(@CurrentUser('id') actorId: string) {
    return this.messageConfigService.resetToDefaults(actorId);
  }
}

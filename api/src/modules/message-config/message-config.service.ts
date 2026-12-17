import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { UpdateMessageConfigDto } from './dto/message-config.dto';
import { DEFAULT_MESSAGE_CONFIG } from './message-config.helper';

@Injectable()
export class MessageConfigService {
  private readonly logger = new Logger(MessageConfigService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getConfig() {
    try {
      const model = (this.prisma as any).academyMessageConfig;
      if (!model) {
        return { id: 'default', ...DEFAULT_MESSAGE_CONFIG };
      }

      let config = await model.findFirst({
        orderBy: { updatedAt: 'desc' },
      });

      if (!config) {
        config = await model.create({
          data: { ...DEFAULT_MESSAGE_CONFIG },
        });
      }

      return config;
    } catch (err: any) {
      this.logger.warn(`Falling back to default message config: ${err?.message}`);
      return { id: 'default', ...DEFAULT_MESSAGE_CONFIG };
    }
  }

  async updateConfig(dto: UpdateMessageConfigDto, actorId?: string) {
    const existing = await this.getConfig();
    const model = (this.prisma as any).academyMessageConfig;

    const payload = {
      ...(dto.academyName !== undefined && { academyName: dto.academyName.trim() || 'RC Academy' }),
      ...(dto.supportPhone !== undefined && { supportPhone: dto.supportPhone.trim() }),
      ...(dto.upiId !== undefined && { upiId: dto.upiId.trim() }),
      ...(dto.upiPayLink !== undefined && { upiPayLink: dto.upiPayLink.trim() }),
      ...(dto.bankDetailsText !== undefined && { bankDetailsText: dto.bankDetailsText }),
      ...(dto.dueDateNoteText !== undefined && { dueDateNoteText: dto.dueDateNoteText }),
      ...(dto.gentleReminderTemplate !== undefined && { gentleReminderTemplate: dto.gentleReminderTemplate }),
      ...(dto.urgentReminderTemplate !== undefined && { urgentReminderTemplate: dto.urgentReminderTemplate }),
      ...(dto.detailedStatusTemplate !== undefined && { detailedStatusTemplate: dto.detailedStatusTemplate }),
      ...(dto.paymentPaidTemplate !== undefined && { paymentPaidTemplate: dto.paymentPaidTemplate }),
      ...(dto.paymentPartialTemplate !== undefined && { paymentPartialTemplate: dto.paymentPartialTemplate }),
      updatedById: actorId || null,
    };

    const updated =
      existing.id && existing.id !== 'default'
        ? await model.update({
            where: { id: existing.id },
            data: payload,
          })
        : await model.create({
            data: { ...DEFAULT_MESSAGE_CONFIG, ...payload },
          });

    if (actorId && (this.prisma as any).auditLog?.create) {
      await (this.prisma as any).auditLog.create({
        data: {
          actorId,
          action: 'MESSAGE_CONFIG_UPDATED',
          entityType: 'AcademyMessageConfig',
          entityId: updated.id,
          details: { updatedFields: Object.keys(dto) },
        },
      });
    }

    return updated;
  }

  async resetToDefaults(actorId?: string) {
    const existing = await this.getConfig();
    const model = (this.prisma as any).academyMessageConfig;

    const updated =
      existing.id && existing.id !== 'default'
        ? await model.update({
            where: { id: existing.id },
            data: {
              ...DEFAULT_MESSAGE_CONFIG,
              updatedById: actorId || null,
            },
          })
        : await model.create({
            data: {
              ...DEFAULT_MESSAGE_CONFIG,
              updatedById: actorId || null,
            },
          });

    if (actorId && (this.prisma as any).auditLog?.create) {
      await (this.prisma as any).auditLog.create({
        data: {
          actorId,
          action: 'MESSAGE_CONFIG_RESET',
          entityType: 'AcademyMessageConfig',
          entityId: updated.id,
          details: { resetToDefaults: true },
        },
      });
    }

    return updated;
  }
}

import { ValidationPipe } from '@nestjs/common';
import { MessageConfigService } from './message-config.service';
import { MessageConfigController } from './message-config.controller';
import { DEFAULT_MESSAGE_CONFIG } from './message-config.helper';
import { UpdateMessageConfigDto } from './dto/message-config.dto';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { UserRoleType } from '@prisma/client';

describe('MessageConfigService & Controller', () => {
  let service: MessageConfigService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      academyMessageConfig: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
      },
    };
    service = new MessageConfigService(mockPrisma);
  });

  it('auto-creates and returns default message templates on first fetch', async () => {
    mockPrisma.academyMessageConfig.findFirst.mockResolvedValue(null);
    mockPrisma.academyMessageConfig.create.mockResolvedValue({
      id: 'cfg-1',
      ...DEFAULT_MESSAGE_CONFIG,
    });

    const cfg = await service.getConfig();

    expect(mockPrisma.academyMessageConfig.create).toHaveBeenCalledTimes(1);
    expect(cfg.gentleReminderTemplate).toBe(DEFAULT_MESSAGE_CONFIG.gentleReminderTemplate);
    expect(cfg.paymentPaidTemplate).toBe(DEFAULT_MESSAGE_CONFIG.paymentPaidTemplate);
    expect(cfg.paymentPartialTemplate).toBe(DEFAULT_MESSAGE_CONFIG.paymentPartialTemplate);
  });

  it('updates saved default templates and records audit log', async () => {
    mockPrisma.academyMessageConfig.findFirst.mockResolvedValue({
      id: 'cfg-1',
      ...DEFAULT_MESSAGE_CONFIG,
    });
    mockPrisma.academyMessageConfig.update.mockImplementation(async ({ data }: any) => ({
      id: 'cfg-1',
      ...DEFAULT_MESSAGE_CONFIG,
      ...data,
    }));

    const updated = await service.updateConfig(
      {
        upiId: 'new@upi',
        gentleReminderTemplate: 'Custom reminder for {student_name} - {balance_amount}',
      },
      'super-admin-1',
    );

    expect(updated.upiId).toBe('new@upi');
    expect(updated.gentleReminderTemplate).toBe('Custom reminder for {student_name} - {balance_amount}');
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorId: 'super-admin-1',
          action: 'MESSAGE_CONFIG_UPDATED',
        }),
      }),
    );
  });

  it('resets templates back to factory defaults', async () => {
    mockPrisma.academyMessageConfig.findFirst.mockResolvedValue({
      id: 'cfg-1',
      ...DEFAULT_MESSAGE_CONFIG,
      upiId: 'custom@upi',
    });
    mockPrisma.academyMessageConfig.update.mockImplementation(async ({ data }: any) => ({
      id: 'cfg-1',
      ...data,
    }));

    const reset = await service.resetToDefaults('super-admin-1');
    expect(reset.upiId).toBe(DEFAULT_MESSAGE_CONFIG.upiId);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'MESSAGE_CONFIG_RESET' }),
      }),
    );
  });

  it('restricts PUT /message-config and POST /message-config/reset strictly to SUPER_ADMIN', async () => {
    const updateRoles = Reflect.getMetadata(
      ROLES_KEY,
      MessageConfigController.prototype.updateConfig,
    );
    const resetRoles = Reflect.getMetadata(
      ROLES_KEY,
      MessageConfigController.prototype.resetDefaults,
    );
    expect(updateRoles).toEqual([UserRoleType.SUPER_ADMIN]);
    expect(resetRoles).toEqual([UserRoleType.SUPER_ADMIN]);

    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
    const validated = await pipe.transform(
      {
        academyName: 'RC Academy',
        paymentPaidTemplate: 'Paid {paid_amount}',
      },
      { type: 'body', metatype: UpdateMessageConfigDto },
    );
    expect(validated.academyName).toBe('RC Academy');
    expect(validated.paymentPaidTemplate).toBe('Paid {paid_amount}');
  });
});

import { Module } from '@nestjs/common';
import { MessageConfigController } from './message-config.controller';
import { MessageConfigService } from './message-config.service';

@Module({
  controllers: [MessageConfigController],
  providers: [MessageConfigService],
  exports: [MessageConfigService],
})
export class MessageConfigModule {}

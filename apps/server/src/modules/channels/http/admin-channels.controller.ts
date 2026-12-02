import { Controller, Get, Inject, Query } from '@nestjs/common';
import { AdminChannelEndpoints, type AdminChannelQuery } from '@weiban/contracts';
import { ContractPipe, RequireAuth } from '../../../platform/index.js';
import { AdminChannelConnections } from '../application/admin-connections.js';

@Controller('api/v1/admin/channels')
@RequireAuth('admin')
export class AdminChannelsController {
  constructor(
    @Inject(AdminChannelConnections) private readonly connections: AdminChannelConnections,
  ) {}

  @Get('connections')
  list(@Query(new ContractPipe(AdminChannelEndpoints.list.query!)) query: AdminChannelQuery) {
    return this.connections.list(query);
  }
}

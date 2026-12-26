import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { FeesProofService } from './fees-proof.service';
import { ExpensesService } from '../expenses/expenses.service';

describe('Local proof authorization security', () => {
  const key = 'proofs/test.pdf';
  const file = {
    buffer: Buffer.from('%PDF-1.4'),
    mimeType: 'application/pdf',
  };

  const modules = [
    {
      name: 'Fees',
      prototype: FeesProofService.prototype,
      model: 'payment',
      roles: [
        'SUPER_ADMIN',
        'ACADEMY_ADMIN',
        'ACCOUNTANT',
        'TEACHER',
        'STAFF',
      ],
    },
    {
      name: 'Expenses',
      prototype: ExpensesService.prototype,
      model: 'expense',
      roles: [
        'SUPER_ADMIN',
        'ACADEMY_ADMIN',
        'ACCOUNTANT',
      ],
    },
  ];

  describe.each(modules)('$name proof security', (module) => {
    let service: any;
    let findFirst: jest.Mock;
    let getLocalFileBuffer: jest.Mock;

    beforeEach(() => {
      findFirst = jest.fn().mockResolvedValue({ id: 'record-1' });
      getLocalFileBuffer = jest.fn().mockReturnValue(file);

      service = Object.create(module.prototype);
      service.prisma = {
        [module.model]: { findFirst },
      };
      service.s3StorageService = { getLocalFileBuffer };
    });

    it.each(module.roles)('allows authorized role %s', async (role) => {
      const result = await service.getAuthorizedLocalProofFile(
        key,
        { id: 'user-1', roles: [role] },
      );

      expect(result).toEqual(file);
      expect(findFirst).toHaveBeenCalledWith({
        where: { proofObjectKey: key },
        select: { id: true },
      });
      expect(getLocalFileBuffer).toHaveBeenCalledWith(key);
    });

    it.each(['STUDENT', 'GUARDIAN', 'UNKNOWN'])(
      'rejects unauthorized role %s',
      async (role) => {
        await expect(
          service.getAuthorizedLocalProofFile(
            key,
            { id: 'user-1', roles: [role] },
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);

        expect(findFirst).not.toHaveBeenCalled();
        expect(getLocalFileBuffer).not.toHaveBeenCalled();
      },
    );

    it('rejects missing user identity', async () => {
      await expect(
        service.getAuthorizedLocalProofFile(
          key,
          { roles: ['SUPER_ADMIN'] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(findFirst).not.toHaveBeenCalled();
    });

    it.each(['', '   ', null, undefined, 123])(
      'rejects invalid key %p',
      async (invalidKey) => {
        await expect(
          service.getAuthorizedLocalProofFile(
            invalidKey,
            { id: 'user-1', roles: ['ACCOUNTANT'] },
          ),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(findFirst).not.toHaveBeenCalled();
        expect(getLocalFileBuffer).not.toHaveBeenCalled();
      },
    );

    it('rejects unregistered or unrelated proof keys', async () => {
      findFirst.mockResolvedValue(null);

      await expect(
        service.getAuthorizedLocalProofFile(
          key,
          { id: 'user-1', roles: ['ACCOUNTANT'] },
        ),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(getLocalFileBuffer).not.toHaveBeenCalled();
    });

    if (module.model === 'expense') {
      it.each(['TEACHER', 'STAFF'])(
        'denies expense access to %s',
        async (role) => {
          await expect(
            service.getAuthorizedLocalProofFile(
              key,
              { id: 'user-1', roles: [role] },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);

          expect(findFirst).not.toHaveBeenCalled();
        },
      );
    }
  });
});

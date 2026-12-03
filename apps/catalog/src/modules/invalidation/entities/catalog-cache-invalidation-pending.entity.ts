import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type PendingInvalidationKind =
  | 'trip.cancelled'
  | 'trip.delayed'
  | 'trip.seats-closed';

@Entity('catalog_cache_invalidation_pending')
@Index('idx_catalog_cache_invalidation_pending_unapplied', ['createdAt'], {
  where: '"applied_at" IS NULL',
})
export class CatalogCacheInvalidationPendingEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 32 })
  kind!: PendingInvalidationKind;

  @Column({ type: 'jsonb' })
  payload!: Record<string, unknown>;

  @Column({
    name: 'created_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  createdAt!: Date;

  @Column({ name: 'applied_at', type: 'timestamptz', nullable: true })
  appliedAt!: Date | null;
}

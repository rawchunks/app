import React, { useMemo } from 'react';
import { FolderOpen } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/hooks/use-pager';
import type { StudioController } from '@/hooks/use-studio';

const COLLECTIONS_PER_PAGE = 5;

export interface StudioCollectionModalsProps {
  ctrl: StudioController;
}

export const StudioCollectionModals: React.FC<StudioCollectionModalsProps> = ({ ctrl }) => {
  const { state, patch, albums, handleCreateAlbum } = ctrl;

  const entries = useMemo(
    () => [
      { id: '', title: 'WORKSPACE', badge: 'DEFAULT' as const },
      ...albums.map((a) => ({ id: a.id, title: a.title.toUpperCase(), badge: 'ALBUM' as const })),
    ],
    [albums],
  );
  const pager = usePager(entries, COLLECTIONS_PER_PAGE, state.activeModal);

  return (
    <>
      <Modal
        guideOwner="studio"
        guideAnchor="studio.collection-list"
        isOpen={state.activeModal === 'collection'}
        onClose={() => patch({ activeModal: null })}
        title="COLLECTION"
        size="sm"
      >
        <div className="studio-param-modal-content">
          <div data-guide="studio.collection-options" className="studio-voice-list">
            {pager.items.map((item) => {
              const isSelected = state.selectedAlbumId === item.id;
              return (
                <button
                  key={item.id || '__workspace__'}
                  type="button"
                  className={`studio-voice-card ${isSelected ? 'active' : ''}`}
                  onClick={() => patch({ selectedAlbumId: item.id, activeModal: null })}
                >
                  <div className="studio-voice-card-header">
                    <div className="studio-voice-card-title-wrap">
                      <FolderOpen size={13} className="studio-voice-card-icon" />
                      <span className="studio-voice-card-name">{item.title}</span>
                    </div>
                    <div className="studio-voice-card-badges">
                      <Badge variant={isSelected ? 'primary' : 'muted'}>{item.badge}</Badge>
                      {isSelected && <span className="studio-voice-card-check">✓</span>}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="collections"
          />

          <div className="studio-param-actions-row">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => patch({ activeModal: null, showNewAlbumModal: true })}
            >
              + CREATE NEW
            </Button>
            <Button variant="primary" size="sm" onClick={() => patch({ activeModal: null })}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        guideOwner="studio"
        guideDraft
        isOpen={state.showNewAlbumModal}
        onClose={() => patch({ showNewAlbumModal: false, newAlbumTitle: '' })}
        title="NEW ALBUM"
      >
        <div data-guide="studio.new-album" className="studio-new-album-body">
          <div className="studio-field-group">
            <label className="studio-field-label">TITLE</label>
            <input
              type="text"
              className="cyber-input-field"
              placeholder="Album title"
              value={state.newAlbumTitle}
              onChange={(e) => patch({ newAlbumTitle: e.target.value })}
              autoFocus
            />
          </div>
          <div className="studio-new-album-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => patch({ showNewAlbumModal: false, newAlbumTitle: '' })}
            >
              CANCEL
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={state.creatingAlbum || !state.newAlbumTitle.trim()}
              onClick={() => void handleCreateAlbum()}
            >
              {state.creatingAlbum ? 'CREATING...' : 'CREATE'}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
};

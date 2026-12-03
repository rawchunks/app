import React from 'react';
import { Modal } from '../modal';
import { Button } from '../button';
import { Song, Album } from '@/lib/schema';
import { Tooltip } from '../daw/tooltip';
import { NetworkSelector } from '../network';

export interface PublishModalProps {
  isOpen: boolean;
  onClose: () => void;
  song: Song | null;
  activeAddress?: string | null;
  formattedAddress?: string;
  albums?: Album[];
  onConfirm: (song: Song) => Promise<boolean>;
  pending?: boolean;
}

export const PublishModal: React.FC<PublishModalProps> = ({
  isOpen,
  onClose,
  song,
  activeAddress,
  formattedAddress,
  albums = [],
  onConfirm,
  pending = false,
}) => {
  if (!song) return null;

  const songAlbums = albums.filter(
    (a) => (song.album_ids?.includes(a.id) ?? false) || (a.song_ids?.includes(song.id) ?? false)
  );
  const albumLabel =
    songAlbums.length > 0
      ? songAlbums.map((a) => a.title).join(', ')
      : song.album_title || 'None (Single)';

  const isRemix = Boolean(song.is_remix || song.source);

  return (
    <Modal guideOwner="publish" guideAnchor="publish.review" guideEntity={song.id} isOpen={isOpen} onClose={onClose} title="CONFIRM PUBLICATION" size="sm" className="publish-modal">
      <div className="publish-content">
        <div className="publish-desc">
          {isRemix
            ? 'Publish your remix to the public Market for streaming.'
            : 'Publish this track to the public Market for streaming and remix licensing.'}
        </div>

        <div className="publish-specs">
          <div className="publish-spec-row">
            <span className="publish-label">ACCOUNT</span>
            <Tooltip title={activeAddress || ''} className="publish-val-wrap">
              <span className="publish-val">
                {formattedAddress || activeAddress || '—'}
              </span>
            </Tooltip>
          </div>

          <div className="publish-spec-row">
            <span className="publish-label">NETWORK</span>
            <NetworkSelector className="publish-network-selector" guide={false} />
          </div>

          <div className="publish-spec-row">
            <span className="publish-label">TRACK TITLE</span>
            <span className="publish-val">{song.title}</span>
          </div>

          <div className="publish-spec-row">
            <span className="publish-label">ALBUM</span>
            <span className="publish-val">
              {albumLabel}
            </span>
          </div>

          <div className="publish-spec-row">
            <span className="publish-label">STREAM RATE</span>
            <span className="publish-val highlight-green">
              ${song.stream_price.toFixed(2)} / MIN
            </span>
          </div>

          {isRemix ? (
            <div className="publish-spec-row">
              <span className="publish-label">EDITION</span>
              <span className="publish-val highlight-cyan">REMIX</span>
            </div>
          ) : (
            <>
              <div className="publish-spec-row">
                <span className="publish-label">TOTAL LICENSES</span>
                <span className="publish-val highlight-cyan">
                  {song.licenses}
                </span>
              </div>

              <div className="publish-spec-row">
                <span className="publish-label">LICENSE PRICE</span>
                <span className="publish-val highlight-cyan">
                  ${song.license_price.toFixed(2)}
                </span>
              </div>
            </>
          )}
        </div>

        <div className="modal-footer-row publish-actions">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            CANCEL
          </Button>
          <Button
            variant="primary"
            size="sm"
            className="btn-solid"
            onClick={async () => {
              const ok = await onConfirm(song);
              if (ok) onClose();
            }}
            disabled={pending}
          >
            {pending ? 'PUBLISHING…' : isRemix ? 'PUBLISH REMIX' : 'CONFIRM & PUBLISH'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

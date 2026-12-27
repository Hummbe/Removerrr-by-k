export async function canvasToBlob(
    canvas,
    type = 'image/png',
    {
        quality,
        unavailableMessage = 'HTML5 canvas.toBlob() API is unavailable in this browser',
        nullBlobMessage = 'Failed to encode canvas pixel buffer to Blob (image may exceed mobile canvas memory limits)'
    } = {}
) {
    if (typeof canvas?.toBlob !== 'function') {
        throw new Error(unavailableMessage);
    }

    return await new Promise((resolve, reject) => {
        try {
            canvas.toBlob(
                (blob) => {
                    if (blob && blob.size > 0) {
                        resolve(blob);
                    } else {
                        reject(new Error(nullBlobMessage));
                    }
                },
                type,
                type === 'image/png' ? undefined : quality
            );
        } catch (error) {
            reject(error);
        }
    });
}
